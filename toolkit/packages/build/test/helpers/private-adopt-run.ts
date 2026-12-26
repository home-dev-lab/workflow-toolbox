import * as fs from 'node:fs'
import { privateAdoptCli, privateModuleCli } from './private-adopt-cli.js'

type Spawned = ReturnType<typeof privateAdoptCli> & { error?: Error | undefined }
export type InstallerOptions = NonNullable<Parameters<typeof privateAdoptCli>[2]>
export type InstallerSpawn = (command: string, args: string[], options: InstallerOptions) => Spawned
type RunOptions = InstallerOptions & { spawn?: InstallerSpawn }

/** The installer child of an in-process script: same interpreter, inherited environment and platform. */
export function privateInstallerSpawn(env: NodeJS.ProcessEnv, platform: string = process.platform): InstallerSpawn {
  return (command, args, options) => {
    // A real spawn reports a vanished cwd as an error result and never starts the child.
    if (options.cwd && !fs.existsSync(options.cwd))
      return { status: null as unknown as number, signal: null, stdout: '', stderr: '', error: new Error(`spawn ${command} ENOENT`) }
    return privateAdoptCli(command, args, { platform, ...options, env: options.env ?? env })
  }
}

/** Run a plugin script (the adopt hook or the installer) in-process, on real files in caller-owned roots. */
export function privateNodeRun(command: string, args: string[], options: RunOptions = {}) {
  const { spawn, ...rest } = options
  const platform = rest.platform ?? process.platform
  const spawnSync = spawn ?? privateInstallerSpawn(rest.env ?? {}, platform)
  const asynchronous = () => { throw new Error('unexpected asynchronous child') }
  return privateModuleCli(command, args, { ...rest, platform,
    modules: { 'node:child_process': { spawnSync, spawn: asynchronous }, ...rest.modules } })
}
