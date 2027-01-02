import { readFileSync as readSource } from 'node:fs'
import type * as NativeFs from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { moduleSandbox } from './module-sandbox.js'
import { memoryFiles } from './memory-files.js'

const memory = memoryFiles()
export const files = memory.fs as unknown as typeof NativeFs
export const process = { env: { HOME: '/fixture/home', WT_CHAT_TOOL_PREFIX: 'mcp__plugin_atrium_atrium__' }, execPath: '/fixture/node' }
export const tmpdir = () => '/fixture/tmp'
const root = fileURLToPath(new URL('../../../../../', import.meta.url))
let epoch = 1_797_120_000_000
class Clock extends Date {
  constructor(value: string | number = epoch) { super(value) }
  static override now() { return epoch }
}
files.mkdirSync(tmpdir(), { recursive: true })

function load(file: string, env: NodeJS.ProcessEnv, cwd: string, input = '', args: string[] = []) {
  let stdout = '', stderr = ''
  const exit = (code: number) => { throw new Error(`unexpected exit ${code}`) }
  const privateProcess = { env: { WT_CHAT_TOOL_PREFIX: 'mcp__plugin_atrium_atrium__', ...env }, cwd: () => cwd, pid: 42, ppid: 1, platform: 'linux',
    argv: ['/fixture/node', file, ...args], exitCode: 0, exit,
    stdout: { write: (text: string) => { stdout += text } }, stderr: { write: (text: string) => { stderr += text } } }
  const fs = { ...files, readFileSync: (path: string | number, encoding?: unknown) =>
    path === 0 ? input : memory.fs.readFileSync(path, encoding),
    writeSync: (fd: number, text: string) => { if (fd === 1) stdout += text; else if (fd === 2) stderr += text; else throw new Error('unexpected descriptor'); return Buffer.byteLength(text) } }
  const sandbox = moduleSandbox({ 'node:fs': fs,
    'node:os': { homedir: () => '/fixture/home', tmpdir },
    'node:child_process': new Proxy({}, { get: () => { throw new Error('unexpected process dependency') } }) },
  { process: privateProcess, Date: Clock, console: {
    log: (text: string) => { stdout += `${text}\n` }, error: (text: string) => { stderr += `${text}\n` } } })
  const exports = sandbox.load(file)
  return { exports, status: privateProcess.exitCode, stdout, stderr }
}

const registryFile = resolve(root, 'plugin/bin/lib/grounding-sources.mjs')
const registry = load(registryFile, process.env, '/fixture').exports
// Preserve the public JS module's untyped API, as in its ordinary TypeScript imports.
export const detectedMcpServerNames = registry.detectedMcpServerNames as (...args: unknown[]) => string[]
export const initUserRegistry = registry.initUserRegistry as (...args: unknown[]) => unknown
type Entry = { family: string; layer: string; query: string; missing: boolean }
type Entries = Omit<Entry[], 'find'> & { find(predicate: (entry: Entry) => boolean): Entry }
export const loadGroundingRegistry = registry.loadGroundingRegistry as (...args: unknown[]) => Entries
export const loadGroundingRegistryReport = registry.loadGroundingRegistryReport as (...args: unknown[]) => { warnings: string[] }
export const outboundClaimTool = registry.outboundClaimTool as (...args: unknown[]) => boolean
export const transcriptGroundingStatus = registry.transcriptGroundingStatus as (...args: unknown[]) => { sourceQueried: boolean | string }

export function spawnSync(binary: string, args: string[], options: { env: NodeJS.ProcessEnv; cwd?: string; input?: string; encoding: string }) {
  if (binary !== process.execPath || options.encoding !== 'utf8') throw new Error('unexpected invocation')
  epoch += 1000
  return load(args[0]!, options.env, options.cwd ?? '/fixture', options.input, args.slice(1))
}

// The content lock reads committed prose, not application state; keep that source-only exemption explicit.
export function readFileSync(file: string, encoding: 'utf8') {
  if (file === resolve(root, 'plugin/skills/deep-grounding/SKILL.md')) return readSource(file, encoding)
  return files.readFileSync(file, encoding)
}
