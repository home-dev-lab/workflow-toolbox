import path, { resolve } from 'node:path'
import { constants } from 'node:fs'
import { moduleSandbox } from './module-sandbox.js'
import { memoryFiles } from './memory-files.js'
import { waveGitFixture } from './wave-facts-git-fixture.js'

export function waveFactsFixture() {
  const memory = memoryFiles(), { fs } = memory
  fs.mkdirSync('/fixture')
  const git = waveGitFixture(fs, memory.entries)
  const process = { env: { GIT_DIR: '/fixture/foreign/.git', GIT_TRACE: '/fixture/trace.log' }, pid: 42, argv: ['node', '/fixture/caller.mjs'], platform: 'linux', cwd: () => '/fixture',
    stdout: { write: () => {} }, stderr: { write: () => {} } }
  class Clock extends globalThis.Date {
    constructor(value: string | number = '2026-11-19T15:00:00.000Z') { super(value) }
    static now() { return 1795100400000 }
  }
  const sandbox = moduleSandbox({ 'node:fs': exclusiveFiles(fs), 'node:path': { ...path, resolve: (...parts: string[]) => resolve('/fixture', ...parts) }, 'node:child_process': { execFileSync: git.execFileSync },
    'node:os': { homedir: () => '/fixture/home', tmpdir: () => '/fixture' } },
  { process, Date: Clock, console, fetch: () => { throw new Error('unexpected network') }, setTimeout: () => 1, clearTimeout: () => {}, AbortController, AbortSignal })
  const root = resolve(import.meta.dirname, '../../../../..')
  const facts = sandbox.load(resolve(root, 'plugin/bin/lib/wave-facts.mjs'))
  const build = sandbox.load(resolve(root, 'toolkit/packages/build/test/fixtures/wave-facts/build-trap-set.mjs'))
  return { ...memory, execFileSync: git.execFileSync, calls: git.calls, repos: git.repos, load: sandbox.load, process, facts, build }
}

function exclusiveFiles(fs: ReturnType<typeof memoryFiles>['fs']) {
  return { ...fs, constants, writeFileSync: (file: string, bytes: string | Uint8Array, options?: { flag?: number | string }) => {
    if (typeof options?.flag === 'number' && (options.flag & constants.O_EXCL) && fs.existsSync(file)) {
      throw Object.assign(new Error(`EEXIST: ${file}`), { code: 'EEXIST' })
    }
    return fs.writeFileSync(file, bytes, options)
  } }
}
