import { lotFiles as fs } from './lot11-memory-files.js'
const promises = Object.fromEntries(Object.entries(fs).filter(([name]) => name.endsWith('Sync')).map(([name, operation]) => [name.slice(0, -4), async (...args: unknown[]) => Reflect.apply(operation as (...args: unknown[]) => unknown, fs, args)]))
;(promises as { open: unknown }).open = async (file: string, flags: string | number, mode?: number) => {
  const fd = fs.openSync(file, flags, mode)
  let position = 0
  return { stat: async () => fs.fstatSync(fd), close: async () => fs.closeSync(fd),
    read: async (buffer: Buffer) => { const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, position); position += bytesRead; return { bytesRead } },
    write: async (buffer: Buffer, offset: number, length: number) => ({ bytesWritten: fs.writeSync(fd, buffer, offset, length) }) }
}
import path, { join } from 'node:path'
import { moduleSandbox } from './module-sandbox.js'
import { EventEmitter } from 'node:events'
import type { CliOptions, Fixture } from './second-opinion-admission-cli.js'

type Settings = { selection?: string[][]; maxBytes?: number; gitFailure?: boolean }

// Exercise the real snapshot/copy/request pipeline; only Git discovery and time are doubled.
export function secondOpinionSnapshot(f: Fixture, settings: Settings = {}) {
  const files = { ...fs, realpathSync: Object.assign((file: string) => fs.realpathSync(path.resolve(f.repo, file)),
    { native: (file: string) => fs.realpathSync.native(path.resolve(f.repo, file)) }) }
  const timers = { setTimeout: () => 1, clearTimeout: () => {} }
  const budgetApi = moduleSandbox({ 'node:perf_hooks': { performance: { now: () => 0 } } }, { ...timers, AbortController })
    .load(new URL('../../../../../plugin/bin/lib/host/admission-snapshot-budget.mjs', import.meta.url))
  const budget = budgetApi.snapshotBudget as (options: object) => unknown
  const runtime = moduleSandbox({ 'node:fs': files, 'node:fs/promises': promises, 'node:path': path,
    'node:os': { tmpdir: () => f.root },
    './admission-snapshot-budget.mjs': { snapshotBudget: (options: object) => budget({ ...options, ...(settings.maxBytes ? { limits: { maxBytes: settings.maxBytes } } : {}) }) },
    ...(settings.gitFailure ? {} : { './admission-snapshot-git.mjs': { trackedSnapshotPaths: async () => settings.selection ?? [['request.md']] } }),
    'node:child_process': { spawn: failedGit },
    './sdk-role-profile.mjs': { withRepositoryGuide: (_repo: string, prompt: string) => prompt },
    './lane-sandbox.mjs': { laneSandboxReadRemedyAllowed: () => false },
    './host/adapter.mjs': { hostAdapter: { resolveCanonicalPath: () => ({ status: 'missing' }) } },
  }, { ...timers, process: Object.assign(new EventEmitter(), {
    env: { HOME: join(f.root, 'home') }, platform: 'darwin', cwd: () => f.repo,
  }), AbortController, AbortSignal })
  const api = runtime.load(new URL('../../../../../plugin/bin/lib/host/second-opinion-snapshot.mjs', import.meta.url))
  return api.withSecondOpinionSnapshot as (options: CliOptions, run: (options: CliOptions) => Promise<number>) => Promise<number>
}

function failedGit() {
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() })
  queueMicrotask(() => { child.stderr.emit('data', Buffer.from('invalid Git worktree')); child.emit('close', 128) })
  return child
}
