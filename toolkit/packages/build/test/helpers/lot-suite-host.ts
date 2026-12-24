import { EventEmitter } from 'node:events'
import { runInNewContext } from 'node:vm'
import { suiteLockPrivateHost as privateHost } from './suite-lock-private-host.js'
import { fixtureFs } from './lot-memory-fs.js'

export function suiteLockPrivateHost(root: string) {
  const host = privateHost(root, { files: fixtureFs })
  host.files.readlinkSync = fixtureFs.readlinkSync
  return host
}

export function installSuiteCommandDouble(host: ReturnType<typeof suiteLockPrivateHost>) {
  host.childProcess.spawn = (command, args, options) => {
    if (command !== '/node' || !Array.isArray(args) || args.length !== 2 || args[0] !== '-e') throw new Error('unexpected child')
    const settings = options as { stdio: string; shell: boolean; env: Record<string, string> }
    if (settings.stdio !== 'inherit' || settings.shell !== false) throw new Error('unexpected child options')
    const child = Object.assign(new EventEmitter(), { pid: 4343, kill() { throw new Error('unexpected signal') } })
    queueMicrotask(() => {
      child.emit('spawn')
      const stopped = new Error('fixture exit')
      let status = 0
      const process = { ...host.process, env: settings.env,
        exit: (code: number) => { status = code; throw stopped } }
      try { runInNewContext(String(args[1]), { process, require: (name: string) => {
        if (name !== 'fs' && name !== 'node:fs') throw new Error('unexpected module')
        return host.files
      } }) } catch (error) { if (error !== stopped) { child.emit('error', error); return } }
      host.clock.monotonic += 17
      child.emit('exit', status, null)
    })
    return child
  }
}
