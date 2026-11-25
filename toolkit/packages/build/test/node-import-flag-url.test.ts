import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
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

function quotedEnd(source: string, start: number) {
  for (let index = start + 1; index < source.length; index++) {
    if (source[index] === '\\') index++
    else if (source[index] === source[start]) return index
  }
  return source.length
}

function expressionEnd(source: string, start: number) {
  let depth = 0
  for (let index = start; index < source.length; index++) {
    const char = source[index]!
    if ('\'"`'.includes(char)) index = quotedEnd(source, index)
    else if ('([{'.includes(char)) depth++
    else if (')]}'.includes(char)) {
      if (depth === 0) return index
      depth--
    }
    else if (depth === 0 && ',;\n'.includes(char)) return index
  }
  return source.length
}

function isUrlExpression(text: string) {
  const prefix = 'pathToFileURL('
  return text.startsWith(prefix) && text.slice(expressionEnd(text, prefix.length)) === ').href'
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
    const value = source.slice(start, expressionEnd(source, start)).trim()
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
