import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { dirname, join, resolve } from 'node:path'
import { expect } from 'vitest'
import { moduleSandbox } from './module-sandbox.js'
import { privateFiles } from './private-files.js'

const files = privateFiles('role-profile')
const root = files.root
const plugin = resolve(import.meta.dirname, '../../../../../plugin')
const fs = files.fs

class FixedDate extends Date {
  constructor(value: string | number = 1_797_120_000_000) { super(value) }
  static now() { return 1_797_120_000_000 }
}

export function roleProfileFixture() {
  const context = join(root, 'context')
  for (const file of ['.claude-plugin/plugin.json', 'hooks/hooks.json']) {
    fs.mkdirSync(dirname(join(context, file)), { recursive: true }); fs.writeFileSync(join(context, file), '{}')
  }
  const process = { env: { HOME: root, PATH: '/synthetic/bin', WT_CONTEXT_MODE_ROOT: context, WT_CONTEXT_PLUGIN_ROOT: context },
    platform: 'linux', execPath: '/synthetic/node', cwd: () => root, stderr: new PassThrough() }
  const sandbox = moduleSandbox({ 'node:fs': fs, 'node:child_process': { spawn: guardProcess(process) },
    'node:os': { homedir: () => root } }, { process, console, Date: FixedDate })
  return { fs, root, pluginRoot: plugin, sdkResolver, process, dispose: files.dispose,
    load: (name: string) => sandbox.load(join(plugin, 'bin/lib', name)) }
}

function guardProcess(process: { execPath: string }) {
  return (binary: string, argv: string[], options: { env: Record<string, string>; stdio: string[] }) => {
    expect(binary).toBe('/synthetic/node'); expect(argv).toEqual([join(plugin, 'bin/wt-unquoted-tool-glob-guard-hook.mjs')])
    expect(options.stdio).toEqual(['pipe', 'pipe', 'pipe'])
    expect(options.env.WT_SDK_ROLE_GUARD_FAILURE).toBe('closed')
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true,
      stdin: { end: (input: string) => queueMicrotask(() => {
        const host = { ...process, env: options.env, exitCode: 0, stdout: { write: (text: string) => child.stdout.write(text) }, stderr: child.stderr }
        const files = { ...fs, readFileSync: (file: string | number, encoding?: BufferEncoding) => file === 0 ? input : fs.readFileSync(file, encoding) }
        moduleSandbox({ 'node:fs': files }, { process: host, console, Date: FixedDate }).load(argv[0]!)
        child.emit('close', host.exitCode)
      }) } })
    return child
  }
}

function sdkResolver(file: string) {
  expect(file).toBe(join(root, 'package.json'))
  return { resolve: (name: string) => {
    expect(name).toBe('@anthropic-ai/claude-agent-sdk')
    return join(root, 'node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs')
  } }
}
