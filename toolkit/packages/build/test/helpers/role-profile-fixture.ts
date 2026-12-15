import * as fs from 'node:fs'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { join, resolve } from 'node:path'
import { expect } from 'vitest'
import { moduleSandbox } from './module-sandbox.js'
import { privateFiles } from './private-files.js'

export function roleProfileFixture() {
  const storage = privateFiles('role-profile')
  const context = join(storage.root, 'context')
  fs.mkdirSync(join(context, '.claude-plugin'), { recursive: true }); fs.mkdirSync(join(context, 'hooks'))
  fs.writeFileSync(join(context, '.claude-plugin', 'plugin.json'), '{}'); fs.writeFileSync(join(context, 'hooks', 'hooks.json'), '{}')
  const process = { env: { HOME: storage.root, PATH: '/synthetic/bin', WT_CONTEXT_MODE_ROOT: context },
    platform: 'linux', execPath: '/synthetic/node', cwd: () => resolve(import.meta.dirname, '../../../..'), stderr: { write: () => {} } }
  const spawn = guardProcess(process)
  const sandbox = moduleSandbox({ 'node:fs': fs, 'node:child_process': { spawn },
    'node:os': { homedir: () => storage.root } }, { process, console })
  return { ...storage, process, load: (name: string) => sandbox.load(resolve(import.meta.dirname, '../../../../../plugin/bin/lib', name)) }
}

function guardProcess(process: { execPath: string }) {
  return (binary: string, argv: string[], options: { env: Record<string, string>; stdio: string[] }) => {
    expect(binary).toBe('/synthetic/node'); expect(argv).toHaveLength(1)
    expect(options.stdio).toEqual(['pipe', 'pipe', 'pipe'])
    expect(options.env.WT_SDK_ROLE_GUARD_FAILURE).toBe('closed')
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true,
      stdin: { end: (input: string) => queueMicrotask(() => {
        const context = { ...process, env: options.env, exitCode: 0, stdout: { write: (text: string) => child.stdout.write(text) },
          stderr: { write: (text: string) => child.stderr.write(text) } }
        const files = { ...fs, readFileSync: (file: fs.PathOrFileDescriptor, ...args: unknown[]) => file === 0 ? input : Reflect.apply(fs.readFileSync, fs, [file, ...args]) }
        moduleSandbox({ 'node:fs': files }, { process: context, console }).load(argv[0]!)
        child.emit('close', context.exitCode)
      }) } })
    return child
  }
}
