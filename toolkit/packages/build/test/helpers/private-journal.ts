import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import * as crypto from 'node:crypto'
import { moduleSandbox } from './module-sandbox.js'
// @ts-expect-error Runtime JavaScript modules.
import type * as Api from '../../../../../plugin/bin/lib/work-journal.mjs'
// @ts-expect-error Runtime JavaScript modules.
import type * as Commands from '../../../../../plugin/bin/lib/work-journal-commands.mjs'
// @ts-expect-error Runtime JavaScript modules.
import type * as Io from '../../../../../plugin/bin/lib/host/work-journal-io.mjs'

const plugin = path.resolve(import.meta.dirname, '../../../../../plugin/bin')

export function privateJournal() {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'journal-unit-'))
  const project = path.join(root, 'project')
  fs.mkdirSync(project)
  const env: Record<string, string> = { HOME: path.join(root, 'home'), XDG_STATE_HOME: path.join(root, 'state'),
    CLAUDE_CONFIG_DIR: path.join(root, 'profile'), CLAUDE_PROJECT_DIR: project, CLAUDECODE: '1',
    WT_WORK_JOURNAL_DIR: path.join(root, 'live'), WT_WORK_JOURNAL_ARCHIVE_DIR: path.join(root, 'archive'),
    WT_WORK_JOURNAL_NOW: '2026-06-02T12:00:00Z' }
  const runtime = journalRuntime(env, project)
  const api = runtime.load(path.join(plugin, 'lib/work-journal.mjs')) as typeof Api
  const commands = runtime.load(path.join(plugin, 'lib/work-journal-commands.mjs')) as typeof Commands
  const io = runtime.load(path.join(plugin, 'lib/host/work-journal-io.mjs')) as typeof Io
  const cli = (args: string[], input = '', overrides = {}) => {
    const run = journalRuntime({ ...env, ...overrides }, project, input, args)
    run.load(path.join(plugin, 'wt-work-journal.mjs'))
    return run.output
  }
  const board = () => {
    fs.mkdirSync(path.join(project, '.claude'), { recursive: true })
    fs.writeFileSync(path.join(project, '.claude/planka.json'), JSON.stringify({ boardId: 'board', baseUrl: 'https://boards.example.test' }))
  }
  return { root, project, env, api, commands, io, runtime, cli, board, files: fs, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) }
}

function journalClock(read: () => number) {
  return class Clock extends Date {
    constructor(value: string | number = read()) { super(utcInput(value)) }
    static now() { return read() }
    getFullYear() { return this.getUTCFullYear() }
    getMonth() { return this.getUTCMonth() }
    getDate() { return this.getUTCDate() }
    getHours() { return this.getUTCHours() }
    getMinutes() { return this.getUTCMinutes() }
    getSeconds() { return this.getUTCSeconds() }
    getTimezoneOffset() { return 0 }
    setDate(day: number) { return this.setUTCDate(day) }
  }
}

export function journalRuntime(env: Record<string, string>, cwd: string, input = '', args?: string[]) {
  let instant = 1780401600000, monotonic = 0
  const output = { status: 0, stdout: '', stderr: '' }
  const entry = path.join(plugin, 'wt-work-journal.mjs')
  const process = { env, pid: 42, platform: globalThis.process.platform, cwd: () => cwd, argv: ['node', args ? entry : path.join(cwd, 'caller.mjs'), ...(args ?? [])],
    get exitCode() { return output.status }, set exitCode(value) { output.status = value },
    kill: () => { throw new Error('unexpected process liveness probe') } }
  const sandbox = moduleSandbox(journalModules(cwd, input), { process, Date: journalClock(() => instant++), performance: { now: () => monotonic++ },
    console: { log: (text: string) => { output.stdout += `${text}\n` }, error: (text: string) => { output.stderr += `${text}\n` } },
    Atomics: { wait: (_view: unknown, _index: number, _value: number, ms: number) => { monotonic += ms; return 'timed-out' } }, SharedArrayBuffer })
  return { ...sandbox, output, setTime: (value: number) => { instant = value } }
}

function journalModules(cwd: string, input: string) {
  let nonce = 0
  const unavailable = () => { throw new Error('unexpected external dependency') }
  return { 'node:fs': { ...fs, readFileSync: (file: fs.PathOrFileDescriptor, options?: Parameters<typeof fs.readFileSync>[1]) => file === 0 ? input : fs.readFileSync(file, options),
    lstatSync: (file: fs.PathLike) => {
      if (!String(file).startsWith(path.dirname(cwd) + path.sep)) throw Object.assign(new Error('no repository marker'), { code: 'ENOENT' })
      return fs.lstatSync(file)
    } },
    'node:os': { homedir: () => path.join(cwd, '../home'), hostname: () => 'fixture' },
    'node:crypto': { ...crypto, randomBytes: (size: number) => { const bytes = Buffer.alloc(size); bytes.writeUInt32BE(++nonce, size - 4); return bytes } },
    'node:child_process': { spawnSync: unavailable, execFileSync: unavailable, spawn: unavailable } }
}

function utcInput(value: string | number) {
  return typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/.test(value) ? `${value}Z` : value
}
