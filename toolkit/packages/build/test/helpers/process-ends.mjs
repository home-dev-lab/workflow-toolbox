import { EventEmitter } from 'node:events'

/** Supply real stream-shaped ends while retaining each host's output and exit policy. */
export function processEnds(process, changed = () => {}) {
  let code = process.exitCode
  const output = (stream = {}) => Object.assign(new EventEmitter(), {
    write: (_text, done) => { done?.(); return true },
  }, stream)
  process.stdout = output(process.stdout)
  process.stderr = output(process.stderr)
  process.stdin = Object.assign(new EventEmitter(), {
    pause() {}, destroy() {}, resume() {}, setEncoding() {},
  }, process.stdin)
  Object.defineProperty(process, 'exitCode', {
    configurable: true, enumerable: true, get: () => code,
    set: value => { code = value; changed(value) },
  })
  return process
}
