import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { hasEvalOrPrintOption, isInvokedDirectly } from '../../../plugin/bin/lib/host/entry-guard.mjs'
const roots: string[] = []
const PLUGIN_ROOT = join(import.meta.dirname, '../../../plugin')

describe('entry execution options', () => {
  it.each(['-e', '--eval', '-p', '--print', '-pe', '-ep', '--eval=code', '--print=code'])(
    'recognizes %s as an eval or print option', (option) => {
      expect(hasEvalOrPrintOption(['--no-warnings', option, 'code'])).toBe(true)
    },
  )
  it.each([[], ['--import', 'file:///entry.mjs'], ['--inspect'], ['--eval-cache'], ['--printable']])(
    'keeps ordinary startup options %j', (...options) => {
      expect(hasEvalOrPrintOption(options)).toBe(false)
    },
  )
})

// A raw comparison between import.meta and process.argv[1] breaks the moment the entrypoint is
// reached through a symlink: import.meta.url is the realpath, argv[1] keeps the link, the
// direct-execution branch never runs, and the file silently does nothing. Every shape counts:
// `file://${argv[1]}`, pathToFileURL(argv[1]), path.resolve(argv[1]) against fileURLToPath or
// import.meta.filename, either operand order. Plugin and toolkit/scripts files must route the comparison
// through the symlink-safe isInvokedDirectly guard, or call realpath on the same line.
// A line-based tripwire, not a proof: it cannot see a comparison split across lines, argv[1]
// read through an alias (a variable, process.argv.at(1)), or Object.is. Every raw guard found in
// this repository so far sat on one line, which is the shape it is built for.
function rawEntryGuardLines(text: string): number[] {
  const out: number[] = []
  text.split('\n').forEach((line, i) => {
    const t = line.trim()
    if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) return
    if (!line.includes('process.argv[1]')) return
    if (!/import\.meta\.(?:url|filename)/.test(line)) return
    if (!/[!=]==?/.test(line)) return
    if (/\brealpath(?:Sync)?\s*\(/.test(line)) return
    out.push(i + 1)
  })
  return out
}

function findRawDirectExecutionComparisons(root: string): string[] {
  const offenders: string[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) { walk(full); continue }
      if (!/\.(?:mjs|cjs|js)$/.test(entry.name)) continue
      for (const line of rawEntryGuardLines(readFileSync(full, 'utf8'))) offenders.push(`${full}:${line}`)
    }
  }
  walk(root)
  return offenders
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('host entry guard private files', () => {
  it('recognizes the same canonical file', () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-entry-guard-')); roots.push(root)
    const file = join(root, 'entry.mjs')
    writeFileSync(file, '')

    expect(isInvokedDirectly(pathToFileURL(file).href, file)).toBe(true)
  })

  it('rejects another canonical file', () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-entry-guard-')); roots.push(root)
    const entry = join(root, 'entry.mjs')
    const other = join(root, 'other.mjs')
    writeFileSync(entry, '')
    writeFileSync(other, '')

    expect(isInvokedDirectly(pathToFileURL(entry).href, other)).toBe(false)
  })

  it.each(['?test', '#test'])('rejects an import URL qualified with %s', (qualifier) => {
    const root = mkdtempSync(join(tmpdir(), 'wt-entry-guard-')); roots.push(root)
    const file = join(root, 'entry.mjs')
    writeFileSync(file, '')

    expect(isInvokedDirectly(`${pathToFileURL(file).href}${qualifier}`, file)).toBe(false)
  })

  it('returns false when either path is unavailable', () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-entry-guard-')); roots.push(root)
    expect(isInvokedDirectly(pathToFileURL(join(root, 'absent.mjs')).href, join(root, 'absent-argv.mjs'))).toBe(false)
    expect(isInvokedDirectly(import.meta.url, '')).toBe(false)
  })
})

describe('host entry guard source tripwire', () => {
  it('flags the raw single-line entry-guard shapes and passes the realpath ones', () => {
    const raw = [
      'if (import.meta.url === `file://${process.argv[1]}`) main()',
      'if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {',
      'if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main()',
      'if (process.argv[1] === fileURLToPath(import.meta.url)) main()',
      'if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {',
      'if (import.meta.url === pathToFileURL(process.argv[1] ?? \'\').href) main()',
      'if (import.meta.url === pathToFileURL(process.argv[1]).href) main() // realpath later',
    ]
    for (const line of raw) expect(rawEntryGuardLines(line), line).toEqual([1])
    expect(rawEntryGuardLines('if (isInvokedDirectly(import.meta.url)) main()')).toEqual([])
    expect(rawEntryGuardLines('if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main()')).toEqual([])
    expect(rawEntryGuardLines('// if (import.meta.url === `file://${process.argv[1]}`) main()')).toEqual([])
  })

  it('never lets a raw import.meta / process.argv[1] entry-guard comparison reappear under plugin/ or toolkit/scripts/', () => {
    const offenders = [PLUGIN_ROOT, join(import.meta.dirname, '..')].flatMap(findRawDirectExecutionComparisons)

    expect(offenders).toEqual([])
  })

})
