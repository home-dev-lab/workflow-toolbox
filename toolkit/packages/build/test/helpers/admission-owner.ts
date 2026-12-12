import { ChildProcess } from 'node:child_process'
import { PassThrough } from 'node:stream'
import { vi } from 'vitest'

export function admissionOwner() {
  const child = new ChildProcess(), stdout = new PassThrough(), stderr = new PassThrough(), shutdown = new PassThrough()
  Object.assign(child, { pid: 42, stdout, stderr, stdio: [null, stdout, stderr, null, shutdown], connected: false, send: vi.fn(() => true) })
  let exit!: () => void
  const exited = new Promise<void>(resolve => { exit = () => { Object.assign(child, { exitCode: 0 }); child.emit('exit', 0); resolve() } })
  const kill = vi.spyOn(child, 'kill').mockReturnValue(true)
  const unref = vi.spyOn(child, 'unref').mockReturnValue(undefined)
  return { child, stdout, stderr, shutdown, exited, exit, kill, unref }
}
