import path, { resolve } from 'node:path'
import * as disk from 'node:fs'
import { tmpdir } from 'node:os'
import { moduleSandbox } from './module-sandbox.js'
import { memoryFiles } from './memory-files.js'
import { waveGitFixture } from './wave-facts-git-fixture.js'
import { fixtureKey } from './fixture-path.js'

export function waveFactsFixture() {
  const rootDir = disk.mkdtempSync(path.join(tmpdir(), 'wave-facts-unit-'))
  const entries = memoryFiles().entries
  const fs = disk as unknown as ReturnType<typeof memoryFiles>['fs']
  const git = waveGitFixture(fs, entries)
  const execFileSync: typeof git.execFileSync = (...args) => {
    entries.clear(); captureTree(rootDir, entries)
    return git.execFileSync(...args)
  }
  const process = { env: { GIT_DIR: path.join(rootDir, 'foreign/.git'), GIT_TRACE: path.join(rootDir, 'trace.log') }, pid: 42, argv: ['node', path.join(rootDir, 'caller.mjs')], platform: 'linux', cwd: () => rootDir,
    stdout: { write: () => {} }, stderr: { write: () => {} } }
  class Clock extends globalThis.Date {
    constructor(value: string | number = '2026-11-19T15:00:00.000Z') { super(value) }
    static now() { return 1795100400000 }
  }
  const sandbox = moduleSandbox({ 'node:fs': disk, 'node:path': { ...path, resolve: (...parts: string[]) => resolve(rootDir, ...parts) }, 'node:child_process': { execFileSync },
    'node:os': { homedir: () => path.join(rootDir, 'home'), tmpdir: () => rootDir } },
  { process, Date: Clock, console, fetch: () => { throw new Error('unexpected network') }, setTimeout: () => 1, clearTimeout: () => {}, AbortController, AbortSignal })
  const root = resolve(import.meta.dirname, '../../../../..')
  const facts = sandbox.load(resolve(root, 'plugin/bin/lib/wave-facts.mjs'))
  const build = sandbox.load(resolve(root, 'toolkit/packages/build/test/fixtures/wave-facts/build-trap-set.mjs'))
  return { fs: disk, rootDir, execFileSync, calls: git.calls, repos: git.repos, load: sandbox.load, process, facts, build,
    cleanup: () => disk.rmSync(rootDir, { recursive: true, force: true }) }
}

function captureTree(root: string, entries: ReturnType<typeof memoryFiles>['entries']) {
  for (const item of disk.readdirSync(root, { withFileTypes: true })) {
    const file = path.join(root, item.name)
    if (item.isSymbolicLink()) continue
    if (item.isDirectory()) { captureTree(file, entries); continue }
    const stat = disk.statSync(file)
    entries.set(fixtureKey(file), { directory: false, content: disk.readFileSync(file), mode: stat.mode, mtimeMs: stat.mtimeMs, ino: stat.ino })
  }
}
