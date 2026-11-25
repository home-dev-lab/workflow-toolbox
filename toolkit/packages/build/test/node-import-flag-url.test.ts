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
const ARRAY_FORM = new RegExp(`['"\`]${FLAG}['"\`]\\s*,\\s*`, 'g')
// `--import=<value>` inside a string or template (NODE_OPTIONS, a single argv entry).
const INLINE_FORM = new RegExp(`${FLAG}=(\\$\\{[^}]*\\}|[^\\s'"\`,]+)`, 'g')

const URL_LITERAL = /^['"`](?:file|data):/

const OPEN = new Set([ts.SyntaxKind.OpenParenToken, ts.SyntaxKind.OpenBracketToken, ts.SyntaxKind.OpenBraceToken])
const CLOSE = new Set([ts.SyntaxKind.CloseParenToken, ts.SyntaxKind.CloseBracketToken, ts.SyntaxKind.CloseBraceToken])
const ENDS_OPERAND = new Set([
  ts.SyntaxKind.Identifier, ts.SyntaxKind.NumericLiteral, ts.SyntaxKind.BigIntLiteral,
  ts.SyntaxKind.StringLiteral, ts.SyntaxKind.NoSubstitutionTemplateLiteral, ts.SyntaxKind.TemplateTail,
  ts.SyntaxKind.RegularExpressionLiteral, ts.SyntaxKind.CloseParenToken, ts.SyntaxKind.CloseBracketToken,
  ts.SyntaxKind.CloseBraceToken, ts.SyntaxKind.ThisKeyword, ts.SyntaxKind.SuperKeyword,
  ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword,
])

function rescanSlash(scanner: ts.Scanner, kind: ts.SyntaxKind, previous: ts.SyntaxKind) {
  const slash = kind === ts.SyntaxKind.SlashToken || kind === ts.SyntaxKind.SlashEqualsToken
  return slash && !ENDS_OPERAND.has(previous) ? scanner.reScanSlashToken() : kind
}

function tokenDepth(scanner: ts.Scanner, kind: ts.SyntaxKind, depth: number, templates: number[]) {
  if (kind === ts.SyntaxKind.CloseBraceToken && templates.at(-1) === depth) {
    kind = scanner.reScanTemplateToken(false)
    if (kind === ts.SyntaxKind.TemplateTail) {
      templates.pop()
      depth--
    }
  }
  else if (kind === ts.SyntaxKind.TemplateHead) {
    depth++
    templates.push(depth)
  }
  else if (OPEN.has(kind)) depth++
  else if (CLOSE.has(kind)) depth--
  return { kind, depth }
}

function* tokens(source: string, start: number) {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, source)
  scanner.resetTokenState(start)
  const templates: number[] = []
  let depth = 0
  let previous = ts.SyntaxKind.Unknown
  for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scanner.scan()) {
    kind = rescanSlash(scanner, kind, previous)
    const state = tokenDepth(scanner, kind, depth, templates)
    kind = state.kind
    depth = state.depth
    yield { kind, depth, end: scanner.getTokenEnd(), text: scanner.getTokenText() }
    previous = kind
  }
}

function valueEnd(source: string, start: number) {
  let end = start
  for (const token of tokens(source, start)) {
    if (token.depth < 0 || (token.depth === 0 && (token.kind === ts.SyntaxKind.CommaToken || token.kind === ts.SyntaxKind.SemicolonToken))) break
    end = token.end
  }
  return end
}

function isIdentifier(token: { kind: ts.SyntaxKind, text: string } | undefined, text: string) {
  return token?.kind === ts.SyntaxKind.Identifier && token.text === text
}

function isUrlExpression(text: string) {
  const list = [...tokens(text, 0)]
  if (!isIdentifier(list[0], 'pathToFileURL') || list[1]?.kind !== ts.SyntaxKind.OpenParenToken) return false
  const close = list.findIndex((token, index) => index > 1 && token.kind === ts.SyntaxKind.CloseParenToken && token.depth === 0)
  return close > 0 && list.length === close + 3
    && list[close + 1]?.kind === ts.SyntaxKind.DotToken
    && isIdentifier(list[close + 2], 'href')
}

function isUrlTemplate(text: string) {
  if (/^(?:file|data):/.test(text)) return true
  return text.startsWith('${') && text.endsWith('}') && isUrlExpression(text.slice(2, -1).trim())
}

function declaredValue(source: string, identifier: string) {
  return new RegExp(`\\b(?:const|let|var)\\s+${identifier}\\s*=\\s*([^\\n]+)`).exec(source)?.[1]?.trim() ?? null
}

function importFlagViolations(source: string) {
  const found: Array<{ value: string, ok: boolean }> = []
  for (const match of source.matchAll(ARRAY_FORM)) {
    const start = match.index + match[0].length
    const value = source.slice(start, valueEnd(source, start)).trim()
    const resolved = /^[A-Za-z_$][\w$]*$/.test(value) ? declaredValue(source, value) ?? value : value
    found.push({ value, ok: isUrlExpression(resolved) || URL_LITERAL.test(resolved) })
  }
  for (const match of source.matchAll(INLINE_FORM)) {
    const value = match[1] ?? ''
    found.push({ value, ok: isUrlTemplate(value) })
  }
  return found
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
      'const env4 = { NODE_OPTIONS: `--import=${pathToFileURL(a).href ? \'C:\' : pathToFileURL(b).href}` }',
      'const env5 = { NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` }',
    ].join('\n')
    expect(importFlagViolations(sample).map(({ value, ok }) => `${ok ? 'ok' : 'BAD'} ${value}`)).toEqual([
      "ok pathToFileURL(join(fixture.directory, 'probe.mjs')).href",
      'ok pathToFileURL(join(a, b)).href',
      'ok pathToFileURL(x).href',
      'ok pathToFileURL(paths[index]).href',
      'ok pathToFileURL(pick({ a, b })).href',
      "ok pathToFileURL(join(a, ',)]')).href",
      'ok `data:text/javascript,${encodeURIComponent(s)}`',
      'BAD join(a, b)',
      'BAD join(a, b)',
      String.raw`BAD pathToFileURL(join(a, b)).href ? 'C:\\probe.mjs' : pathToFileURL(x).href`,
      'BAD pathToFileURL(join(a, b)).href.slice(7)',
      'ok pathToFileURL(a).href',
      'BAD join(b, c)',
      "BAD ${pathToFileURL(a).href ? 'C:' : pathToFileURL(b).href}",
      'ok ${pathToFileURL(preload).href}',
    ])
  })

  it('reads values the way the JavaScript lexer does', () => {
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
      "spawnSync(node, ['--import', pathToFileURL(x).href\n  + '/../C:/probe.mjs', cli])",
    ].join('\n')
    expect(importFlagViolations(sample).map(({ value, ok }) => `${ok ? 'ok' : 'BAD'} ${value}`)).toEqual([
      'ok pathToFileURL(x /* ) */).href',
      'ok pathToFileURL(/x)/.source).href',
      'ok pathToFileURL(x).href',
      String.raw`ok pathToFileURL(join(a, 'it\'s,)')).href`,
      'ok `data:text/javascript,${`a,${b}`}`',
      'BAD pathToFileURL(join(a,b)).href\n  ' + String.raw`? 'C:\\probe.mjs' : pathToFileURL(x).href`,
      'BAD join(a, b)',
      "BAD pathToFileURL(x).href\n  + '/../C:/probe.mjs'",
      'ok ${pathToFileURL(\n  preload\n).href}',
      'ok ${pathToFileURL(preload, undefined).href}',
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
