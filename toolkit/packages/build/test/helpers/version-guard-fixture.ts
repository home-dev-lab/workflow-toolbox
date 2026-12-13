import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { memoryFiles, memoryIndex } from './memory-index.js'
import { moduleSandbox } from './entry-module-sandbox.js'

const plugin = fileURLToPath(new URL('../../../../../plugin', import.meta.url))
const memory = memoryFiles()
const repositories = new Map<string, ReturnType<typeof memoryIndex>>()
let sequence = 0

export const mkdirSync = memory.fs.mkdirSync
export const writeFileSync = memory.fs.writeFileSync
export const existsSync = memory.fs.existsSync
export function rmSync(file: string, options: { recursive: boolean; force: boolean }) {
  if (!options.recursive || !options.force) throw new Error('fixture cleanup requires recursive force')
  for (const candidate of memory.files.keys()) if (candidate.startsWith(`${file}/`)) memory.files.delete(candidate)
}
export const tmpdir = () => '/fixtures'
export function mkdtempSync(prefix: string) {
  const root = `${prefix}${++sequence}`
  mkdirSync(root, { recursive: true })
  return root
}

export function git(root: string, ...args: string[]) {
  if (!repositories.has(root)) repositories.set(root, memoryIndex(root, memory))
  return repositories.get(root)!.git(...args)
}

export function runVersionHook(cwd: string, input: string, extraEnv: NodeJS.ProcessEnv = {}, hook = 'wt-version-guard-hook.mjs', replacements: Record<string, string> = {}) {
  let stdout = '', stderr = ''
  const write = (fd: number, text: string) => { if (fd === 1) stdout += text; else stderr += text }
  const fs = { ...memory.fs, readFileSync: (file: string | number, encoding?: string) => {
    if (file === 0) return input
    return memory.fs.readFileSync(String(file), encoding)
  }, writeSync: write }
  const env = { HOME: '/fixtures/home', CLAUDE_CONFIG_DIR: '/fixtures/config', WT_GUARD_JOURNAL_DIR: '/fixtures/journal', WT_GUARD_JOURNAL_TEST_ORIGIN: '1', ...extraEnv }
  const process = { env, exitCode: 0, cwd: () => cwd, pid: 42, ppid: 41, stdout: { write: (text: string) => write(1, text) }, stderr: { write: (text: string) => write(2, text) } }
  const calls: Array<{ program: string; args: string[]; options: Record<string, unknown> }> = []
  const execFileSync = (program: string, args: string[], options: Record<string, unknown>) => {
    calls.push({ program, args, options })
    const repo = repositories.get(cwd)
    if (!repo) throw new Error('not a git repository')
    return repo.run(program, args, options, hook === 'wt-plugin-release-record-guard-hook.mjs')
  }
  const modules = {
    'node:fs': fs, 'node:child_process': { execFileSync },
    'node:os': { homedir: () => '/fixtures/home', tmpdir: () => '/fixtures' },
  }
  moduleSandbox(join(plugin, 'bin', hook), { process, replacements, modules })
  return { stdout, stderr, status: process.exitCode, calls }
}

export function resetVersionFixture() {
  memory.files.clear(); memory.directories.clear(); memory.directories.add('/'); repositories.clear()
  mkdirSync('/fixtures', { recursive: true })
  mkdirSync(join(plugin, '.claude-plugin'), { recursive: true })
  writeFileSync(join(plugin, '.claude-plugin/plugin.json'), '{"name":"workflow-toolbox","version":"1.0.0"}')
  mkdirSync('/fixtures/config/plugins/store', { recursive: true })
  writeFileSync('/fixtures/config/plugins/store/wt-secret-guard.json', '{"salt":"fixture","detections":{"entries":[]}}')
}
