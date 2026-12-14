import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const fixtures = new URL('../packages/build/test/fixtures/model-selection-history/', import.meta.url)
const root = mkdtempSync(join(tmpdir(), 'model-selection-history-'))
const files = readdirSync(fixtures).filter(name => name.endsWith('.mjs.txt'))
const paths = new Map(files.map(name => [name.slice(0, -4).replace(/^plugin_bin_/, '').replace(/^lib_/, 'lib/'), name]))

// Only module specifiers change in the temporary executable copies. Selection code stays verbatim.
for (const [relative, file] of paths) {
  const original = new URL(`../../plugin/bin/${relative}`, import.meta.url)
  const source = readFileSync(new URL(file, fixtures), 'utf8').replace(/from '([^']+)'/g, (match, specifier) => {
    if (!specifier.startsWith('.')) return match
    const target = new URL(specifier, original)
    const historical = [...paths].find(([candidate]) => new URL(`../../plugin/bin/${candidate}`, import.meta.url).href === target.href)
    return `from '${historical ? pathToFileURL(join(root, historical[1].slice(0, -4))).href : target.href}'`
  })
  writeFileSync(join(root, file.slice(0, -4)), source)
}

export function historicalSource(relative) {
  const file = paths.get(relative)
  if (!file) throw new Error(`authoritative historical source unavailable: ${relative}`)
  return readFileSync(new URL(file, fixtures), 'utf8')
}

export async function historicalModule(relative) {
  const file = paths.get(relative)
  if (!file) throw new Error(`authoritative historical module unavailable: ${relative}`)
  return import(pathToFileURL(join(root, file.slice(0, -4))).href)
}

export function disposeHistoricalModules() { rmSync(root, { recursive: true, force: true }) }
process.once('exit', disposeHistoricalModules)
