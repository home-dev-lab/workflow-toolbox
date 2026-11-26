import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import * as ts from 'typescript'
import { describe, expect, it } from 'vitest'

// Node's --import / --loader take a module SPECIFIER, i.e. a URL. A bare OS path works on POSIX
// by accident and crashes on Windows (`d:\...` is read as the URL scheme 'd:',
// ERR_UNSUPPORTED_ESM_URL_SCHEME). This guard reads every tracked test and plugin script that
// hands one of those flags a value, and requires that value to be built as a URL.

const REPO = resolve(__dirname, '../../../..')
const SELF = basename(__filename)
const FLAG = '--(?:import|loader|experimental-loader)'
// `'--import', <expr>` in an argv array.
const ARRAY_FORM = new RegExp(`['"\`]${FLAG}['"\`]\\s*,\\s*([^,\\]\\n]+)`, 'g')
// `--import=<value>` inside a string or template (NODE_OPTIONS, a single argv entry).
const INLINE_FORM = new RegExp(`${FLAG}=(\\$\\{[^}]*\\}|[^\\s'"\`,]+)`, 'g')

const URL_EXPRESSION = /^pathToFileURL\(.*\)\.href$/s
const URL_LITERAL = /^['"`](?:file|data):/
const URL_TEMPLATE = /^(?:\$\{pathToFileURL\(.*\)\.href\}|file:|data:)/s

function declaredValue(source: string, identifier: string) {
  return new RegExp(`\\b(?:const|let|var)\\s+${identifier}\\s*=\\s*([^\\n]+)`).exec(source)?.[1]?.trim() ?? null
}

// The next expression in the flag's array, argument list or comma expression.
function nextSibling(flag: ts.Node): ts.Node | undefined {
  const parent = flag.parent
  if (ts.isArrayLiteralExpression(parent)) return parent.elements[parent.elements.indexOf(flag as ts.Expression) + 1]
  if ((ts.isCallExpression(parent) || ts.isNewExpression(parent)) && parent.arguments) {
    const index = parent.arguments.indexOf(flag as ts.Expression)
    return index < 0 ? undefined : parent.arguments[index + 1]
  }
  if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.CommaToken && parent.left === flag) return parent.right
  return undefined
}

// Only an unwrapped, non-optional pathToFileURL(...).href expression qualifies.
function isExactUrlCall(node: ts.Node) {
  return ts.isPropertyAccessExpression(node) && !node.questionDotToken && node.name.text === 'href'
    && ts.isCallExpression(node.expression) && !node.expression.questionDotToken
    && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === 'pathToFileURL'
}

function findNode(root: ts.SourceFile, start: number, accept: (node: ts.Node) => boolean): ts.Node | undefined {
  let found: ts.Node | undefined
  const visit = (node: ts.Node): void => {
    if (found || node.getStart(root) > start || node.end <= start) return
    if (node.getStart(root) === start && accept(node)) { found = node; return }
    ts.forEachChild(node, visit)
  }
  visit(root)
  return found
}

function rescuedValue(root: ts.SourceFile, flagStart: number) {
  const isFlag = (node: ts.Node) => ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)
  const flag = findNode(root, flagStart, isFlag)
  const value = flag && nextSibling(flag)
  if (!value || !isExactUrlCall(value)) return null
  return value.getText(root)
}

function resolvedValue(source: string, captured: string) {
  return /^[A-Za-z_$][\w$]*$/.test(captured) ? declaredValue(source, captured) ?? captured : captured
}

function importFlagViolations(source: string) {
  const found: Array<{ value: string, ok: boolean }> = []
  let root: ts.SourceFile | undefined
  for (const match of source.matchAll(ARRAY_FORM)) {
    const captured = match[1]?.trim() ?? ''
    const resolved = resolvedValue(source, captured)
    if (isUrlValue(resolved)) { found.push({ value: captured, ok: true }); continue }
    // Parse only a not-ok regex verdict: scanning from a match cannot recover its context.
    root ??= ts.createSourceFile('guarded.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    const rescued = rescuedValue(root, match.index)
    found.push(rescued === null ? { value: captured, ok: false } : { value: rescued, ok: true })
  }
  for (const match of source.matchAll(INLINE_FORM)) {
    const value = match[1] ?? ''
    found.push({ value, ok: URL_TEMPLATE.test(value) })
  }
  return found
}

function isUrlValue(value: string) {
  return URL_EXPRESSION.test(value) || URL_LITERAL.test(value)
}

function trackedScripts() {
  const listing = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', 'toolkit', 'plugin', 'plugins'], { cwd: REPO, encoding: 'utf8' })
  // The index still lists scripts deleted by an unstaged change; scan the current working tree.
  return listing.split('\0').filter((file) => /\.(?:[cm]?[jt]s)$/.test(file) && !file.includes('/node_modules/') && !file.includes('/dist/') && basename(file) !== SELF && existsSync(resolve(REPO, file)))
}

describe('node --import / --loader arguments are URLs', () => {
  it('flags a bare path and accepts the URL spellings', () => {
    const sample = [
      "const BAD = fileURLToPath(new URL('./x.mjs', import.meta.url))",
      "const GOOD = pathToFileURL(fileURLToPath(new URL('./x.mjs', import.meta.url))).href",
      "spawnSync(node, ['--import', BAD, cli])",
      "spawnSync(node, ['--import', GOOD, cli])",
      "spawnSync(node, ['--import', pathToFileURL(stub).href, cli])",
      "spawnSync(node, ['--loader', '/abs/loader.mjs'])",
      'const env = { NODE_OPTIONS: `--import=${preload}` }',
      'const env2 = { NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` }',
      "const env3 = { NODE_OPTIONS: '--import=data:text/javascript,1' }",
    ].join('\n')
    expect(importFlagViolations(sample).map(({ value, ok }) => `${ok ? 'ok' : 'BAD'} ${value}`)).toEqual([
      'BAD BAD',
      'ok GOOD',
      'ok pathToFileURL(stub).href',
      "BAD '/abs/loader.mjs'",
      'BAD ${preload}',
      'ok ${pathToFileURL(preload).href}',
      'ok data:text/javascript',
    ])
  })

  it('extracts complete nested values and rejects compound URL expressions', () => {
    const sample = [
      "'--import', pathToFileURL(join(a, b)).href",
      "const argv = ['--import', pathToFileURL(join(fixture.directory, 'probe.mjs')).href, cli]",
      "spawnSync(node, ['--import', pathToFileURL(join(a, b)).href, cli])",
      "args.push('--import', pathToFileURL(x).href)",
      "spawnSync(node, ['--loader', pathToFileURL(paths[index]).href])",
      "spawnSync(node, ['--experimental-loader', pathToFileURL(pick({ a, b })).href])",
      "spawnSync(node, ['--import', pathToFileURL(join(a, ',)]')).href, cli])",
      'spawnSync(node, [\'--import\', `data:text/javascript,${encodeURIComponent(s)}`, cli])',
      "spawnSync(node, ['--import', join(a, b), cli])",
      "args.push('--import', join(a, b))",
      String.raw`spawnSync(node, ['--import', pathToFileURL(join(a, b)).href ? 'C:\\probe.mjs' : pathToFileURL(x).href, cli])`,
      "spawnSync(node, ['--import', pathToFileURL(join(a, b)).href.slice(7), cli])",
      "spawnSync(node, ['--import', pathToFileURL(a).href, '--import', join(b, c)])",
      'const env5 = { NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` }',
    ].join('\n')
    expect(importFlagViolations(sample).map(({ value, ok }) => `${ok ? 'ok' : 'BAD'} ${value}`)).toEqual([
      'ok pathToFileURL(join(a, b)).href',
      "ok pathToFileURL(join(fixture.directory, 'probe.mjs')).href",
      'ok pathToFileURL(join(a, b)).href',
      'ok pathToFileURL(x).href',
      'ok pathToFileURL(paths[index]).href',
      'ok pathToFileURL(pick({ a, b })).href',
      "ok pathToFileURL(join(a, ',)]')).href",
      'ok `data:text/javascript',
      'BAD join(a',
      'BAD join(a',
      'BAD pathToFileURL(join(a',
      'BAD pathToFileURL(join(a',
      'ok pathToFileURL(a).href',
      'BAD join(b',
      'ok ${pathToFileURL(preload).href}',
    ])
  })

  it('accepts a URL call whatever its arguments contain', () => {
    const sample = [
      'const env6 = `--import=${pathToFileURL(\n  preload\n).href}`',
      'const env7 = `--import=${pathToFileURL(preload, undefined).href}`',
      "args.push('--import', pathToFileURL(x /* ) */).href, cli)",
      "args.push('--import', pathToFileURL(/x)/.source).href, cli)",
      "spawn(node, [\n  '--import',\n  pathToFileURL(x).href // the hook\n])",
      String.raw`args.push('--import', pathToFileURL(join(a, 'it\'s,)')).href)`,
      'args.push(\'--import\', `data:text/javascript,${`a,${b}`}`, cli)',
      String.raw`args.push('--import', pathToFileURL(join(a,b)).href` + "\n  "
      + String.raw`? 'C:\\probe.mjs' : pathToFileURL(x).href, cli)`,
      "args.push('--import', join(a, b) // x\n)",
    ].join('\n')
    expect(importFlagViolations(sample).map(({ value, ok }) => `${ok ? 'ok' : 'BAD'} ${value}`)).toEqual([
      'ok pathToFileURL(x /* ) */).href',
      'ok pathToFileURL(/x)/.source).href',
      'ok pathToFileURL(x).href',
      String.raw`ok pathToFileURL(join(a, 'it\'s,)')).href`,
      'ok `data:text/javascript',
      'BAD pathToFileURL(join(a',
      'BAD join(a',
      'ok ${pathToFileURL(\n  preload\n).href}',
      'ok ${pathToFileURL(preload, undefined).href}',
    ])
  })

  it('judges the value in code, not text inside comments or strings', () => {
    // Starting at a match loses string and escape context, and confuses regexes with division.
    const sample = [
      "// args.push('--import', pathToFileURL(a, b).href)",
      "const text = \"args.push('--import', pathToFileURL(a, b).href)\"",
      "const payload = \"', 'y')).href.slice(7)); //\"",
      "const script = `args.push('--import', pathToFileURL(join('x${payload}', b)).href)`",
      String.raw`const escaped = "args.push('--import', pathToFileURL(join('x\x27, \x27y\x27)).href.slice(7)); //', b)).href)"`,
      "args.push('--import', pathToFileURL(x++ / y ? 'a' : 'b').href + z / q).href;",
      "args.push('--import', pathToFileURL(x! / y ? 'a' : 'b').href + z / q).href;",
      "args.push('--import', x.pathToFileURL(a, b).href)",
      "args.push('--import', pathToFileURL(a, b)?.href)",
      "args.push('--import', (pathToFileURL(a, b).href))",
      "args.push('--import', toURL(join(a, b)).href)",
      "new Worker(f, { execArgv: ['--import', pathToFileURL(join(a, b)).href] })",
      "spawn(node, [`--import`, pathToFileURL(join(a, b)).href])",
      "spawn(node, [\"--loader\", pathToFileURL(join(a, b)).href, cli])",
      "args.push('--import', /* the hook */ pathToFileURL(join(a, b)).href)",
    ].join('\n')
    expect(importFlagViolations(sample).map(({ value, ok }) => `${ok ? 'ok' : 'BAD'} ${value}`)).toEqual([
      'BAD pathToFileURL(a',
      'BAD pathToFileURL(a',
      "BAD pathToFileURL(join('x${payload}'",
      String.raw`BAD pathToFileURL(join('x\x27`,
      "BAD pathToFileURL(x++ / y ? 'a' : 'b').href + z / q).href;",
      "BAD pathToFileURL(x! / y ? 'a' : 'b').href + z / q).href;",
      'BAD x.pathToFileURL(a',
      'BAD pathToFileURL(a',
      'BAD (pathToFileURL(a',
      'BAD toURL(join(a',
      'ok pathToFileURL(join(a, b)).href',
      'ok pathToFileURL(join(a, b)).href',
      'ok pathToFileURL(join(a, b)).href',
      'ok pathToFileURL(join(a, b)).href',
    ])
  })

  it('every tracked test and plugin script passes a URL', () => {
    const files = trackedScripts()
    const seen: string[] = []
    const violations: string[] = []
    for (const file of files) {
      for (const { value, ok } of importFlagViolations(readFileSync(resolve(REPO, file), 'utf8'))) {
        seen.push(file)
        if (!ok) violations.push(`${file}: ${value}`)
      }
    }
    // Witnesses: files known to spawn with --import; a scan that misses them scanned nothing.
    expect(seen).toEqual(expect.arrayContaining([
      'toolkit/packages/build/test/pilot-decision-store.test.ts',
      'toolkit/packages/build/test/quota-probe-token.test.ts',
      'toolkit/packages/build/test/service-watch.test.ts',
      'plugins/wt-rules-on-demand/test/store-join.test.mjs',
    ]))
    expect(violations).toEqual([])
  })
})
