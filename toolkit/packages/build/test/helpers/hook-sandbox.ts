import { resolve } from 'node:path'
import { moduleSandbox } from './module-sandbox.js'
import { memoryFiles } from './memory-files.js'

export function hookSandbox(memory = memoryFiles()) {
  memory.fs.mkdirSync('/fixture', { recursive: true })
  const env: Record<string, string | undefined> = { HOME: '/fixture/home', CLAUDE_CONFIG_DIR: '/fixture/config',
    CLAUDE_PLUGIN_DATA: '/fixture/data', XDG_STATE_HOME: '/fixture/state', WT_GUARD_JOURNAL_DIR: '/fixture/journal' }
  for (const path of Object.values(env)) if (path) memory.fs.mkdirSync(path, { recursive: true })
  const root = resolve(import.meta.dirname, '../../../../..')
  memory.fs.mkdirSync(resolve(root, 'plugin/.claude-plugin'), { recursive: true })
  memory.fs.writeFileSync(resolve(root, 'plugin/.claude-plugin/plugin.json'), '{"name":"workflow-toolbox","version":"0.1.0"}')
  function run(file: string, input: unknown, extraEnv: Record<string, string | undefined> = {}, args: string[] = [], modules = {}) {
    const entry = resolve(root, 'plugin/bin', file)
    memory.fs.mkdirSync(resolve(entry, '..'), { recursive: true })
    if (!memory.fs.existsSync(entry)) memory.fs.writeFileSync(entry, '')
    let stdout = '', stderr = '', status = 0
    const exit = (code: number) => { status = code; throw exit }
    const process = { env: { ...env, ...extraEnv }, argv: ['node', resolve(root, 'plugin/bin', file), ...args],
      execPath: '/runtime/node', pid: 42, ppid: 1, platform: 'linux', getuid: () => 1000,
      cwd: () => '/fixture', uptime: () => 0, on: () => {}, once: () => {},
      stdout: { on: () => {}, write: (text: string) => { stdout += text } },
      stderr: { on: () => {}, write: (text: string) => { stderr += text } }, exit, exitCode: 0 }
    const fs = { ...memory.fs, readFileSync: (path: string | number, encoding?: unknown) =>
      path === 0 ? JSON.stringify(input) : memory.fs.readFileSync(path, encoding) }
    const unavailable = () => { throw new Error('unexpected external process') }
    fs.writeSync = (fd: number, text: string) => { if (fd === 2) stderr += text; else stdout += text; return text.length }
    const sandbox = moduleSandbox({ 'node:fs': fs, 'node:os': { homedir: () => '/fixture/home', tmpdir: () => '/fixture' },
      'node:child_process': { execFileSync: unavailable, spawnSync: unavailable, spawn: unavailable }, ...modules },
    { process, Date: fixedDate, console: { log: (text: string) => { stdout += `${text}\n` }, error: (text: string) => { stderr += `${text}\n` } } })
    try { sandbox.load(resolve(root, 'plugin/bin', file)) } catch (error) { if (error !== exit) throw error }
    return { get stdout() { return stdout }, get stderr() { return stderr },
      get status() { return status || process.exitCode }, signal: null, load: sandbox.load }
  }
  return { ...memory, env, run }
}

class fixedDate extends globalThis.Date {
  constructor(value: string | number = 1_797_120_000_000) { super(value) }
  static now() { return 1_797_120_000_000 }
}
