import { EventEmitter } from 'node:events'
import type { ChildProcessByStdio } from 'node:child_process'
import type { Readable } from 'node:stream'
import { scriptContext, runAsyncScript, SCRIPT_NOW } from './async-script.js'

type Timer = { at: number, callback: () => void, repeat?: number, cancelled?: boolean }
let timers: Timer[] = []
let now = 0
export const setTimeout = (callback: () => void, ms: number) => { const timer = { at: now + ms, callback }; timers.push(timer); return timer }
export const setInterval = (callback: () => void, ms: number) => { const timer = { at: now + ms, callback, repeat: ms }; timers.push(timer); return timer }
export const clearTimeout = (timer: Timer) => { timer.cancelled = true; timers = timers.filter(item => item !== timer) }
export const clearInterval = clearTimeout

function advance(ms: number) {
  const end = now + ms
  while (true) {
    timers.sort((a, b) => a.at - b.at)
    const timer = timers[0]
    if (!timer || timer.at > end) break
    timers.shift(); now = Math.max(now, timer.at); timer.callback()
    if (timer.repeat && !timer.cancelled) { timer.at += timer.repeat; timers.push(timer) }
  }
  now = Math.max(now, end)
}

class EndWatch {}
class VirtualChild extends EventEmitter {
  stdout = Object.assign(new EventEmitter(), { setEncoding: () => {} })
  stderr = Object.assign(new EventEmitter(), { setEncoding: () => {} })
  exitCode: number | null = null
  signalCode: string | null = null
  kill(signal: string) {
    if (this.signalCode) return
    this.signalCode = signal
    queueMicrotask(() => this.emit('exit', null, signal))
  }
}

export function spawn(_binary: string, args: string[], options: { env: NodeJS.ProcessEnv, stdio?: unknown, cwd?: string, filesystem?: object }) {
  if (_binary !== process.execPath || options.stdio?.toString() !== 'ignore,pipe,pipe') throw new Error('unexpected watcher spawn options')
  timers = []; now = 0
  const child = new VirtualChild()
  const context = scriptContext(options.env, args, text => child.stdout.emit('data', text), (callback, ms) => {
    advance(ms)
    if (child.signalCode) throw new EndWatch()
    queueMicrotask(callback)
  }, () => SCRIPT_NOW + now)
  context.process.cwd = () => options.cwd ?? '/fixture'
  context.filesystem = options.filesystem
  queueMicrotask(() => {
    void runAsyncScript(args[0]!, context).catch(error => {
      if (error instanceof EndWatch) return
      child.exitCode = 1
      child.emit('error', error)
      child.emit('exit', 1)
    })
  })
  return child as unknown as ChildProcessByStdio<null, Readable, Readable>
}
