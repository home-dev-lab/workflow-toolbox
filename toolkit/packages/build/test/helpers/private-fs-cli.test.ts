import { mkdirSync, mkdtempSync as realMkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { execPrivateCli, privateRuntime, runPrivateCli, mkdtempSync } from './private-fs-cli.js'
import { withoutRealDeps } from './no-real-deps.js'

const entry = fileURLToPath(new URL('../../../../../plugin/bin/wt-memory-index-check.mjs', import.meta.url))

it('runs the unchanged argv slice, CLI exit and real file adapters without a launcher or clock', () => {
  const root = mkdtempSync(join(tmpdir(), 'wt-private-runtime-'))
  try {
    writeFileSync(join(root, 'fact.md'), 'Fact.\n')
    writeFileSync(join(root, 'MEMORY.md'), '- [Fact](fact.md)\n')
    const output = join(root, 'out.json')
    const result = withoutRealDeps(() => runPrivateCli('node', [entry, '--store', root, '--json', '--out', output], { encoding: 'utf8' }))
    expect(result).toEqual({ status: 0, stdout: '', stderr: '', signal: null })
    expect(JSON.parse(readFileSync(output, 'utf8'))).toMatchObject({ hasIndex: true, entryLines: 1, reachableFiches: 1, flagged: false })
    expect(() => execPrivateCli('node', [entry], { encoding: 'utf8' })).toThrow('CLI exited 2')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('keeps the import entry condition inactive unless argv names the hook', () => {
  const root = mkdtempSync(join(tmpdir(), 'wt-private-import-'))
  try {
    const hook = fileURLToPath(new URL('../../../../../plugin/bin/wt-merge-target-guard-hook.mjs', import.meta.url))
    const input = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git merge a b' } })
    expect(privateRuntime(root, {}, input).execute(hook)).toEqual({ status: 0, stdout: '', stderr: '', signal: null })
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('rejects a transport other than the explicit node/utf8 contract', () => {
  expect(() => runPrivateCli('shell', [entry], { encoding: 'utf8' })).toThrow('expected node entry with utf8 output')
  expect(() => runPrivateCli('node', [entry])).toThrow('expected node entry with utf8 output')
})

it.each([undefined, '', 'explicit-home'])('HOME uses the private fallback for %j', (home) => {
  const root = mkdtempSync(join(tmpdir(), 'wt-private-home-'))
  try {
    const env = home === undefined ? {} : { HOME: home && join(root, home) }
    const runtime = privateRuntime(root, env)
    const files = runtime.load(fileURLToPath(new URL('../../../../../plugin/bin/lib/host/model-fallback-files.mjs', import.meta.url))) as { expandHome: (path: string) => string }
    expect(files.expandHome('~/child')).toBe(join(home ? join(root, 'explicit-home') : root, 'child'))
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('accepts the OS-resolved spelling of a root created behind a symlinked temp directory', () => {
  // macOS returns /private/var/folders for a root built under /var/folders; a junction reproduces that on every host.
  const real = realMkdtempSync(join(tmpdir(), 'wt-private-real-'))
  const alias = `${real}-alias`
  symlinkSync(real, alias, 'junction')
  try {
    const root = mkdtempSync(join(alias, 'root-'))
    const resolved = realpathSync(root)
    expect(resolved).not.toBe(root)
    mkdirSync(join(resolved, 'store'))
    writeFileSync(join(resolved, 'store', 'probe.mjs'), "import { readFileSync } from 'node:fs'\nexport const read = (file) => readFileSync(file, 'utf8')\n")
    writeFileSync(join(resolved, 'store', 'fact.txt'), 'fact\n')
    const probe = privateRuntime(root).load(join(resolved, 'store', 'probe.mjs')) as { read: (file: string) => string }
    expect(probe.read(join(resolved, 'store', 'fact.txt'))).toBe('fact\n')
  } finally { rmSync(alias, { force: true }); rmSync(real, { recursive: true, force: true }) }
})
