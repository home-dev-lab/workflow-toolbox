import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { isInvokedDirectly } from '../../../plugin/bin/lib/host/entry-guard.mjs'
import { analyzeSource } from './source-analysis.mjs'
import { dependencyHits } from './dependency-rules.mjs'

export { maskSource, tokenize } from './lexer.mjs'

export function sanitize(text) {
  return text.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[redacted-email]')
    .replace(/.*(?:user\.name|authorName|author_name|committerName|GIT_AUTHOR_NAME|GIT_COMMITTER_NAME).*$/g, '[redacted identity source line]')
}

function explanation(verdict, families) {
  if (verdict === 'clean') return 'Assertions use pure values, repository inputs, temporary fixtures, or explicit doubles without an observed real dependency.'
  if (verdict === 'keep-integration') return 'The marked integration file retains its explicit runtime boundary; fake incidental timing and environment inputs.'
  return `The unit file reaches ${families.join(', ')}; inject the corresponding clock, host, IO, or runner seam.`
}

export function classifySource(source, file = 'input.test.ts', override = {}, options) {
  const state = analyzeSource(source, options)
  const hits = dependencyHits(state)
  const kind = /\.integration\.test\.|\.e2e\./.test(file) ? 'integration' : 'unit'
  const families = override.families ?? [...hits.keys()].sort()
  const verdict = override.verdict ?? (kind === 'integration' ? 'keep-integration' : families.length ? 'convert' : 'clean')
  const lines = source.split('\n')
  const proof = override.lines ?? [...new Set([...hits.values()].flatMap(set => [...set]))].sort((a, b) => a - b)
  const evidence = proof.filter(line => line > 0 && line <= lines.length)
    .map(line => ({ line, text: sanitize(lines[line - 1]).trim().slice(0, 160) }))
  return { file, kind, families, evidence, verdict, why: override.why ?? explanation(verdict, families) }
}

const ignored = new Set(['node_modules', '.git', '.lane', 'dist', 'coverage'])

function walk(directory, root) {
  if (!fs.existsSync(directory)) return []
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    if (ignored.has(entry.name)) return []
    const target = path.join(directory, entry.name)
    if (entry.isDirectory()) return walk(target, root)
    return /(?:\.test\.(?:ts|mjs|js)|\.e2e\.[^/]+)$/.test(entry.name) ? [path.relative(root, target).split(path.sep).join('/')] : []
  })
}

export function inventoryFor(root, overrides = {}, onRow = () => {}) {
  const resolveImport = importResolver(path.resolve(root))
  return ['toolkit', 'plugin', 'plugins'].flatMap(name => walk(path.join(root, name), root)).sort()
    .map(file => {
      const row = classifySource(fs.readFileSync(path.join(root, file), 'utf8'), file, overrides[file],
        { resolveImport: imported => resolveImport(path.resolve(root, file), imported) })
      onRow(row)
      return row
    })
}

// The containment check compares canonical spellings on both sides: a root reached through a
// symlink (macOS temp dirs live under /var, a link to /private/var) must not reject its own files.
function realContainment(root) {
  let realRoot = null
  return target => {
    realRoot ??= fs.realpathSync(root)
    return fs.realpathSync(target).startsWith(realRoot + path.sep)
  }
}

function importResolver(root) {
  const active = new Set()
  const insideRealRoot = realContainment(root)
  return function resolveImport(parent, imported, depth = 0) {
    if (!imported.module.startsWith('.')) return null
    const target = resolveModule(parent, imported.module)
    if (!target) return null
    // Summarize test helpers, not arbitrary application graphs or host adapters.
    if (!helperSource(root, target)) return null
    if (depth >= 3 || !target.startsWith(root + path.sep) || active.has(target) || !fs.existsSync(target)) return null
    if (!insideRealRoot(target)) return null
    active.add(target)
    try {
      const state = analyzeSource(fs.readFileSync(target, 'utf8'), { summary: true })
      state.resolveImport = binding => resolveImport(target, binding, depth + 1)
      return state
    } finally { active.delete(target) }
  }
}

function helperSource(root, target) {
  const relative = path.relative(root, target).split(path.sep).join('/')
  return /(?:^|\/)(?:test|test-support|helpers|fixtures)\//.test(relative) ||
    /^toolkit\/[^/]+\.[cm]?[jt]s$/.test(relative)
}

function resolveModule(parent, module) {
  const requested = path.resolve(path.dirname(parent), module)
  const stem = requested.replace(/\.[cm]?[jt]s$/, '')
  return [requested, `${stem}.ts`, `${stem}.mts`, `${stem}.mjs`, `${requested}/index.ts`]
    .find(file => fs.existsSync(file) && fs.statSync(file).isFile())
}

// `files` is the filesystem seam: each OS reports a refused rename with its own code
// (EISDIR on Linux and macOS, EPERM on Windows), and the caller sees that code unchanged.
export function atomicWrite(file, contents, files = fs) {
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    files.writeFileSync(temporary, contents, { flag: 'wx', mode: 0o600 })
    files.renameSync(temporary, file)
  } finally {
    files.rmSync(temporary, { force: true })
  }
}

export function runInventory(root, output = path.join(root, '.lane'), overrideFile = path.join(output, 'overrides.json')) {
  const overrides = fs.existsSync(overrideFile) ? JSON.parse(fs.readFileSync(overrideFile, 'utf8')) : {}
  const inventory = inventoryFor(path.resolve(root), overrides)
  fs.mkdirSync(output, { recursive: true })
  atomicWrite(path.join(output, 'inventory.json'), JSON.stringify(inventory, null, 2) + '\n')
  atomicWrite(path.join(output, 'convert-list.txt'), inventory.filter(row => row.verdict === 'convert')
    .map(row => row.file + '\t' + row.families.join(',')).join('\n'))
  return inventory
}

function main(args) {
  if (args.includes('--help')) {
    console.log('Usage: node scripts/test-conversion/classify-dependencies.mjs [checkout-root] [output-directory] [overrides.json]')
    return
  }
  const root = path.resolve(args[0] ?? '.')
  const inventory = runInventory(root, args[1], args[2])
  const verdicts = {}
  for (const row of inventory) verdicts[row.verdict] = (verdicts[row.verdict] ?? 0) + 1
  console.log(JSON.stringify({ files: inventory.length, verdicts }))
}

if (isInvokedDirectly(import.meta.url)) main(process.argv.slice(2))
