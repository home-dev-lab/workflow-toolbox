import { describe, expect, it } from 'vitest'
import { join, dirname } from 'node:path'
import { memoryFiles } from './helpers/memory-files.js'
import { unsealedClaudeSpawns } from './helpers/claude-spawn-scanner.js'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

it('the committed sealed launch remains present and sealed', () => {
  const root = fileURLToPath(new URL('../../../..', import.meta.url))
  const file = 'toolkit/packages/build/test/plugin-host-validate.integration.test.ts'
  expect(existsSync(join(root, file))).toBe(true)
  expect(unsealedClaudeSpawns(root).filter(hit => hit.startsWith(`${file}:`))).toEqual([])
})
it('reports advisory unsealed launches in the committed tree', () => {
  const root = fileURLToPath(new URL('../../../..', import.meta.url))
  const hits = unsealedClaudeSpawns(root)
  if (hits.length) console.warn(`claude-config-isolation: ${hits.length} unsealed real-claude spawn(s):\n  ${hits.join('\n  ')}`)
  expect(Array.isArray(hits)).toBe(true)
})

function scan(entries: Record<string, string>) {
  const { fs } = memoryFiles()
  const root = '/fixture/scanner'
  fs.mkdirSync(join(root, 'toolkit'), { recursive: true })
  fs.mkdirSync(join(root, 'plugins'), { recursive: true })
  for (const [file, content] of Object.entries(entries)) {
    fs.mkdirSync(dirname(join(root, file)), { recursive: true })
    fs.writeFileSync(join(root, file), content)
  }
  return unsealedClaudeSpawns(root, fs as unknown as Parameters<typeof unsealedClaudeSpawns>[1]).sort()
}

describe('the scanner sees the launch shapes it claims', () => {
  it('flags unsealed launches, including a comment saying "unsealed", exec strings and shell substitutions', () => {
    expect(scan({
      'toolkit/test/x.test.ts': [
        "spawnSync(CLAUDE, ['--version']) // unsealed on purpose",
        "execSync('claude plugin validate .')",
        "spawnSync(CLAUDE, ['--version'], { env: sealed.env })",
      ].join('\n'),
      'toolkit/test/run.sh': 'out="$(claude plugin validate "$dir" --strict)"\n',
    })).toEqual(['toolkit/test/run.sh:1', 'toolkit/test/x.test.ts:1', 'toolkit/test/x.test.ts:2'])
  })
})

describe('scanner launch and seal alternatives', () => {
  it.each(['spawn', 'spawnSync', 'execFile', 'execFileSync', 'execa'])('sees %s with symbolic and quoted binaries', (launcher) => {
    for (const binary of ['CLAUDE', "'claude'", '"claude"', '`claude`']) {
      expect(scan({ 'toolkit/test/x.ts': `${launcher}(${binary}, [])` })).toEqual(['toolkit/test/x.ts:1'])
    }
  })
  it.each(['exec', 'execSync'])('sees %s command strings', (launcher) => {
    expect(scan({ 'toolkit/test/x.ts': `${launcher}('claude plugin validate .')` })).toEqual(['toolkit/test/x.ts:1'])
  })
  it.each(['model', 'plugin-dir', 'setting-sources'])('sees shell --%s including env prefixes', (flag) => {
    expect(scan({ 'plugins/fixtures/x.sh': `"env MODE=test claude --${flag} x"` })).toEqual(['plugins/fixtures/x.sh:1'])
  })
  it.each(['sealed.env', 'sealedClaudeEnv({})'])('accepts the seal %s', (seal) => {
    expect(scan({ 'toolkit/test/x.ts': `spawnSync(CLAUDE, [], { env: ${seal} })` })).toEqual([])
  })
  it('rejects near-miss executable and seal names without hiding adjacent hits', () => {
    expect(scan({ 'toolkit/test/x.ts': ["spawnSync('claudex', [])", 'spawnSync(CLAUDEX, [])',
      'spawnSync(CLAUDE, [], { env: unsealed.env })', 'spawnSync(CLAUDE, [], { env: unsealedClaudeEnv({}) })'].join('\n')
    })).toEqual(['toolkit/test/x.ts:3', 'toolkit/test/x.ts:4'])
  })
})

describe('scanner committed-tree traversal policy', () => {
  it.each(['js', 'cjs', 'mjs', 'ts', 'cts', 'mts', 'sh'])('scans supported .%s fixtures', (extension) => {
    expect(scan({ [`plugins/fixtures/nested/x.${extension}`]: 'spawn(CLAUDE, [])' })).toEqual([`plugins/fixtures/nested/x.${extension}:1`])
  })
  it('skips dependency, generated and hidden trees, non-tests and extension suffixes', () => {
    const launch = 'spawn(CLAUDE, [])'
    expect(scan(Object.fromEntries(['toolkit/node_modules/test/x.ts', 'toolkit/dist/test/x.ts',
      'toolkit/.hidden/test/x.ts', 'toolkit/src/x.ts', 'toolkit/test/x.ts.bak', 'toolkit/test/x.txt',
      'plugins/src/kept.test.ts'].map((file) => [file, launch])))).toEqual(['plugins/src/kept.test.ts:1'])
  })
})
