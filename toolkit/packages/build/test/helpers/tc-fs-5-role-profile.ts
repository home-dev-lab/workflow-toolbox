import { readFileSync, readdirSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { dirname, join, resolve } from 'node:path'
import { expect } from 'vitest'
import { memoryFiles } from './memory-files.js'
import { moduleSandbox } from './module-sandbox.js'

const memory = memoryFiles()
const root = '/fixture/roles'
const plugin = resolve(import.meta.dirname, '../../../../../plugin')
const fs = { ...memory.fs, cpSync: copyTree }
fs.mkdirSync(root, { recursive: true })

function copyTree(from: string, to: string, options: { recursive: boolean }) {
  expect(options).toEqual({ recursive: true })
  fs.mkdirSync(to, { recursive: true })
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    if (typeof entry === 'string') throw new Error('expected directory entries')
    const source = join(from, entry.name), target = join(to, entry.name)
    if (entry.isDirectory()) copyTree(source, target, options)
    else fs.writeFileSync(target, fs.readFileSync(source))
  }
}

function seedPlugin() {
  for (const name of readdirSync(join(plugin, 'bin')).filter((name) => name.endsWith('.mjs'))) {
    fs.mkdirSync(join(plugin, 'bin'), { recursive: true })
    fs.writeFileSync(join(plugin, 'bin', name), '')
  }
  for (const name of ['hooks.json', 'hooks.js']) {
    const file = join(plugin, 'hooks-modules/pilot-guard/hooks', name)
    fs.mkdirSync(dirname(file), { recursive: true }); fs.writeFileSync(file, '')
  }
  for (const skill of ['changelog', 'lesson-harvest', 'deep-grounding', 'stale-card-sweep']) {
    const file = join(plugin, 'skills', skill, 'SKILL.md')
    fs.mkdirSync(dirname(file), { recursive: true }); fs.writeFileSync(file, readFileSync(file, 'utf8'))
  }
}

class FixedDate extends Date {
  constructor(value: string | number = 1_797_120_000_000) { super(value) }
  static now() { return 1_797_120_000_000 }
}

export function roleProfileFixture() {
  seedPlugin()
  const context = join(root, 'context')
  for (const file of ['.claude-plugin/plugin.json', 'hooks/hooks.json']) {
    fs.mkdirSync(dirname(join(context, file)), { recursive: true }); fs.writeFileSync(join(context, file), '{}')
  }
  const process = { env: { HOME: root, PATH: '/synthetic/bin', WT_CONTEXT_MODE_ROOT: context },
    platform: 'linux', execPath: '/synthetic/node', cwd: () => root, stderr: new PassThrough() }
  const sandbox = moduleSandbox({ 'node:fs': fs, 'node:child_process': { spawn: guardProcess(process) },
    'node:os': { homedir: () => root } }, { process, console, Date: FixedDate })
  return { process, dispose: () => {}, load: (name: string) => sandbox.load(join(plugin, 'bin/lib', name)) }
}

function guardProcess(process: { execPath: string }) {
  return (binary: string, argv: string[], options: { env: Record<string, string>; stdio: string[] }) => {
    expect(binary).toBe('/synthetic/node'); expect(argv).toEqual([join(plugin, 'bin/wt-unquoted-tool-glob-guard-hook.mjs')])
    expect(options.stdio).toEqual(['pipe', 'pipe', 'pipe'])
    expect(options.env.WT_SDK_ROLE_GUARD_FAILURE).toBe('closed')
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true,
      stdin: { end: (input: string) => queueMicrotask(() => {
        const host = { ...process, env: options.env, exitCode: 0, stdout: { write: (text: string) => child.stdout.write(text) }, stderr: child.stderr }
        const files = { ...fs, readFileSync: (file: string | number, encoding?: unknown) => file === 0 ? input : fs.readFileSync(file, encoding) }
        moduleSandbox({ 'node:fs': files }, { process: host, console, Date: FixedDate }).load(argv[0]!)
        child.emit('close', host.exitCode)
      }) } })
    return child
  }
}

export const { chmodSync, mkdtempSync, mkdirSync, readFileSync: readFixture, rmSync, writeFileSync } = fs
export const tmpdir = () => root
export const createRequire = (file: string) => {
  expect(file).toBe(join(root, 'package.json'))
  return { resolve: (name: string) => {
    expect(name).toBe('@anthropic-ai/claude-agent-sdk')
    return join(root, 'node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs')
  } }
}
