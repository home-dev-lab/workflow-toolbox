import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { memoryFiles, memoryIndex } from './memory-index.js'
import { moduleSandbox } from './entry-module-sandbox.js'
import * as realFs from 'node:fs'
import { tmpdir as realTmpdir } from 'node:os'
import { fixtureKey } from './fixture-path.js'

const plugin = fileURLToPath(new URL('../../../../../plugin', import.meta.url))
const memory = memoryFiles()
let privateRoot: string | undefined
const diskFiles = new Map<string, string>()
const currentMemory = () => privateRoot ? { files: diskFiles, fs: realFs } : memory
const repositories = new Map<string, ReturnType<typeof memoryIndex>>()
let sequence = 0

export const mkdirSync: typeof memory.fs.mkdirSync = (file, options) => { currentMemory().fs.mkdirSync(file, options) }
export const writeFileSync = (file: string, body: string) => currentMemory().fs.writeFileSync(file, body)
export const existsSync = (file: string) => currentMemory().fs.existsSync(file)
export function rmSync(file: string, options: { recursive: boolean; force: boolean }) {
  if (!options.recursive || !options.force) throw new Error('fixture cleanup requires recursive force')
  if (privateRoot) { realFs.rmSync(file, options); return }
  for (const candidate of memory.files.keys()) if (candidate.startsWith(`${file}/`)) memory.files.delete(candidate)
}
export const tmpdir = () => privateRoot ?? '/fixtures'
export function mkdtempSync(prefix: string) {
  if (privateRoot) return realFs.mkdtempSync(prefix)
  const root = `${prefix}${++sequence}`
  mkdirSync(root, { recursive: true })
  return root
}

export function git(root: string, ...args: string[]) {
  if (privateRoot) collectDiskFiles(root)
  if (!repositories.has(root)) repositories.set(root, memoryIndex(root, currentMemory()))
  return repositories.get(root)!.git(...args)
}

export function runVersionHook(cwd: string, input: string, extraEnv: NodeJS.ProcessEnv = {}, hook = 'wt-version-guard-hook.mjs', replacements: Record<string, string> = {}) {
  let stdout = '', stderr = ''
  const write = (fd: number, text: string) => { if (fd === 1) stdout += text; else stderr += text }
  const fs = { ...currentMemory().fs, readFileSync: (file: string | number, encoding?: string) => {
    if (file === 0) return input
    return currentMemory().fs.readFileSync(String(file), encoding as BufferEncoding)
  }, writeSync: write }
  const env = fixtureEnvironment(extraEnv)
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
    'node:os': { homedir: () => join(tmpdir(), 'home'), tmpdir },
  }
  moduleSandbox(join(plugin, 'bin', hook), { process, replacements, modules })
  return { stdout, stderr, status: process.exitCode, calls }
}

function fixtureEnvironment(extraEnv: NodeJS.ProcessEnv) {
  return { HOME: join(tmpdir(), 'home'), CLAUDE_CONFIG_DIR: join(tmpdir(), 'config'),
    WT_GUARD_JOURNAL_DIR: join(tmpdir(), 'journal'), WT_GUARD_JOURNAL_TEST_ORIGIN: '1', ...extraEnv }
}

function collectDiskFiles(root: string) {
  for (const entry of realFs.readdirSync(root, { withFileTypes: true })) {
    const file = join(root, entry.name)
    if (entry.isDirectory()) collectDiskFiles(file)
    else diskFiles.set(fixtureKey(file), realFs.readFileSync(file, 'utf8'))
  }
}

export function resetPrivateVersionFixture() {
  privateRoot = realFs.mkdtempSync(join(realTmpdir(), 'version-guard-'))
  diskFiles.clear(); repositories.clear()
  const store = join(privateRoot, 'config/plugins/store')
  realFs.mkdirSync(store, { recursive: true })
  realFs.writeFileSync(join(store, 'wt-secret-guard.json'), '{"salt":"fixture","detections":{"entries":[]}}')
}

export function cleanupPrivateVersionFixture() {
  if (!privateRoot) throw new Error('private fixture was not initialized')
  realFs.rmSync(privateRoot, { recursive: true, force: true })
  privateRoot = undefined
}

export function resetVersionFixture() {
  memory.files.clear(); memory.directories.clear(); memory.directories.add('/'); repositories.clear()
  mkdirSync('/fixtures', { recursive: true })
  mkdirSync(join(plugin, '.claude-plugin'), { recursive: true })
  writeFileSync(join(plugin, '.claude-plugin/plugin.json'), '{"name":"workflow-toolbox","version":"1.0.0"}')
  mkdirSync('/fixtures/config/plugins/store', { recursive: true })
  writeFileSync('/fixtures/config/plugins/store/wt-secret-guard.json', '{"salt":"fixture","detections":{"entries":[]}}')
}
