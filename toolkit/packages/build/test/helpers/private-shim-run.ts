import * as fs from 'node:fs'
import { privateModuleCli } from './private-adopt-cli.js'

export type ShimOptions = {
  env: NodeJS.ProcessEnv
  cwd?: string | undefined
  fs?: Record<string, unknown>
  startError?: Error
}

// An adopted launcher run in-process: no execve here, so it takes its spawn path, and the launched
// target runs in-process too. Real exec, signals and descriptor behaviour belong to the integration twin.
export function privateShim(shim: string, args: string[], options: ShimOptions) {
  const written = { 1: '', 2: '' }
  let target: ReturnType<typeof privateModuleCli> | undefined
  const { env, cwd } = options
  const spawn = (command: string, argv: string[]) => {
    if (!options.startError) target = privateModuleCli(command, argv, { env, cwd })
    return {
      kill: () => true,
      once: (event: string, handler: (...values: unknown[]) => void) => {
        if (event === 'error' && options.startError) handler(options.startError)
        if (event === 'close' && target) handler(target.status, null)
      },
    }
  }
  const writeSync = (fd: 1 | 2, value: string) => { written[fd] += value; return value.length }
  const result = privateModuleCli(process.execPath, [shim, ...args], {
    env, cwd, modules: { 'node:fs': { ...fs, writeSync, ...options.fs }, 'node:child_process': { spawn } },
  })
  return { status: result.status, signal: null,
    stdout: written[1] + result.stdout + (target?.stdout ?? ''), stderr: written[2] + result.stderr + (target?.stderr ?? '') }
}
