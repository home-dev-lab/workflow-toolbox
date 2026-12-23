// Runs the shipped watch program whole, in this process, on a clock that only its poll wait moves.
// `useWatchFolder()` gives each test a folder of its own: transcripts, liveness records, journals.
import * as fs from 'node:fs'
import * as fsp from 'node:fs/promises'
import * as nodePath from 'node:path'
import * as crypto from 'node:crypto'
import * as url from 'node:url'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { isolatedModule } from './isolated-module.js'
import { moduleSandbox } from './module-sandbox.js'

export type Rec = Record<string, unknown>
const REPO_ROOT = resolve(import.meta.dirname, '../../../../..')
const WATCH = join(REPO_ROOT, 'plugin/bin/wt-arc-watch.mjs')
export const MIN = 60_000
const T0 = Date.parse('2026-12-22T08:00:00.000Z')
export const SESSION = '11111111-1111-4111-8111-111111111111'
export const PILOT = 'apilot0001'
export const CHILD = 'achild0001'
export const at = (minute: number) => new Date(T0 + minute * MIN)

export const message = (minute: number, role: string, content: unknown, extra: Rec = {}) =>
  ({ type: role, timestamp: at(minute).toISOString(), message: { role, content, ...extra } })
export const told = (minute: number, text: string) => message(minute, 'user', text)
export const endTurn = (minute: number) => message(minute, 'assistant', [{ type: 'text', text: 'waiting' }], { stop_reason: 'end_turn' })
export const calls = (minute: number, id: string) => message(minute, 'assistant', [{ type: 'tool_use', id, name: 'Bash', input: { command: 'x' } }], { stop_reason: 'tool_use' })
export const launch = (minute: number, task: string) => [calls(minute, `toolu_${task}`),
  { ...message(minute, 'user', [{ type: 'tool_result', tool_use_id: `toolu_${task}`, content: 'started' }]), toolUseResult: { backgroundTaskId: task } }]
export const ended = (minute: number, task: string) => told(minute, `<task-notification>\n<task-id>${task}</task-id>\n<tool-use-id>toolu_${task}</tool-use-id>\n`
  + '<status>completed</status>\n<summary>Background command "x" completed (exit code 0)</summary>\n</task-notification>')

let root = ''
export function useWatchFolder(beforeEach: (hook: () => void) => void, afterEach: (hook: () => void) => void) {
  beforeEach(() => { root = fs.mkdtempSync(join(tmpdir(), 'arc-silence-')) })
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }) })
}
export const inFolder = (...parts: string[]) => join(root, ...parts)

export const agentFile = (id: string, extension = 'jsonl') =>
  join(root, 'config/projects', join(root, 'project').replace(/[^A-Za-z0-9-]/g, '-'), SESSION, 'subagents', `agent-${id}.${extension}`)
export function write(file: string, text: string) {
  fs.mkdirSync(nodePath.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}
/** Writes an agent's transcript; its file date is `modified`, or the date of its last record. */
export function agent(id: string, records: Rec[], meta: Rec = {}, modified?: number) {
  const last = records.at(-1)!.timestamp as string
  write(agentFile(id, 'meta.json'), JSON.stringify({ agentType: 'pilot', description: id, spawnDepth: 1, ...meta }))
  write(agentFile(id), records.map((record) => `${JSON.stringify({ ...record, agentId: id, sessionId: SESSION })}\n`).join(''))
  const date = modified === undefined ? new Date(last) : at(modified)
  fs.utimesSync(agentFile(id), date, date)
}
export const declare = (id: string, fields: Rec = {}) => write(join(root, 'liveness', `${id}.json`), JSON.stringify({ agentId: id,
  agentIdSource: 'brief', scope: 'card:1', complete: false, waitingOn: 'none', worktree: null, updatedAt: at(0).toISOString(), ...fields }))

type Run = { from: number; polls: number; every?: number; before?: (poll: number) => void; session?: string;
  program?: string; readFile?: typeof fsp.readFile }
const environment = (session: string) => ({ CLAUDE_CONFIG_DIR: join(root, 'config'), CLAUDE_CODE_SESSION_ID: session, WT_LIVENESS_DIR: join(root, 'liveness'),
  WT_OUTBOUND_GUARD_DIR: join(root, 'guard'), WT_WATCH_SKIP_JOURNAL_DIR: join(root, 'skips'), WT_DELEGATE_WAKE_DIR: join(root, 'wake') })

function sandbox(session: string, now: () => number, setTimer: (callback: () => void, ms?: number) => unknown, print: (text: string) => void,
  program = WATCH, readFile = fsp.readFile) {
  const args = ['--project', join(root, 'project'), '--stale', '10', '--poll', '5', '--boot-at', at(-20).toISOString(), '--session-started-at', at(-10).toISOString()]
  const process = { argv: ['node', WATCH, ...args], env: environment(session), pid: 1, platform: 'linux', cwd: () => root,
    stdout: { on: () => {}, write: print }, stderr: { write: print }, exit: (code: number) => { throw new Error(`the watch exited with ${code}`) } }
  class FixedDate extends Date {
    constructor(...value: [] | [string | number]) { super(value.length ? value[0]! : now()) }
    static override now() { return now() }
  }
  const globals = { process, Date: FixedDate, setTimeout: setTimer, clearTimeout: () => {}, Buffer, URL }
  const refuse = { execFileSync: () => { throw new Error('the watch reached a child process') } }
  const modules = { 'node:fs': { ...fs, writeSync: (_fd: number, text: string) => { print(text) } }, 'node:fs/promises': { ...fsp, readFile },
    'node:os': { homedir: () => root }, 'node:child_process': refuse }
  const libs = moduleSandbox(modules, globals)
  const fixed: Rec = { ...modules, 'node:path': nodePath, 'node:crypto': crypto, 'node:url': url }
  const imports = new Proxy(fixed, { has: () => true, get: (target, name: string) => name in target ? target[name] : libs.load(join(nodePath.dirname(program), name)) })
  return { imports, globals }
}

/** Runs the watch for `polls` polls, `every` minutes apart, and returns what each poll printed. Only
 * the poll wait moves the clock; any other timer is a time limit that must never be reached. */
export async function watch({ from, polls, every = 1, before = () => {}, session = SESSION, program = WATCH, readFile }: Run) {
  let clock = at(from).getTime()
  const printed = ['']
  const print = (text: string) => { printed[printed.length - 1] += text }
  await new Promise<void>((stop, fail) => {
    const setTimer = (callback: () => void, ms?: number) => {
      if (ms !== 5000) return { unref: () => {} }
      if (printed.length === polls) { stop(); return {} }
      printed.push('')
      clock += every * MIN
      before(printed.length)
      setImmediate(callback)
      return {}
    }
    const { imports, globals } = sandbox(session, () => clock, setTimer, print, program, readFile)
    isolatedModule(url.pathToFileURL(program), imports, globals).then(() => fail(new Error('the watch ended')), fail)
  })
  return printed.map((text) => text.split('\n').filter(Boolean))
}
export const about = (polls: string[][], id: string) => polls.map((lines) => lines.filter((line) => line.includes(`${SESSION}/agent-${id}.jsonl`)))

export const pilotAsleep = [told(0, 'go'), ...launch(0, 'bwait1'), endTurn(1)]
export const childOf = { spawnDepth: 2, parentAgentId: PILOT }
export const childStuck = [told(0, 'go'), calls(1, 'toolu_c')]
export function sleepingPair() {
  agent(PILOT, pilotAsleep)
  declare(PILOT)
  agent(CHILD, childStuck, childOf)
}
export const wakePilotAt = (minute: number) => agent(PILOT, [...pilotAsleep, ended(minute, 'bwait1'), endTurn(minute)])
