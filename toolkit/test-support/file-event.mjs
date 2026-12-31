import { watch } from 'node:fs'

export const FILE_EVENT_POLL_MS = 20

function observeProcess(child, description, finish) {
  if (!child) return () => {}
  const exited = (code, signal) => finish(new Error(`process exited (${code ?? signal}) before ${description}`))
  const failed = error => finish(error)
  child.once('exit', exited)
  child.once('error', failed)
  if (child.exitCode != null || child.signalCode != null) exited(child.exitCode, child.signalCode)
  return () => { child.off('exit', exited); child.off('error', failed) }
}

function observeAbort(signal, description, finish) {
  if (!signal) return () => {}
  const aborted = () => finish(new Error(`aborted waiting for ${description}`, { cause: signal.reason }))
  signal.addEventListener('abort', aborted, { once: true })
  if (signal.aborted) aborted()
  return () => signal.removeEventListener('abort', aborted)
}

function publicationDeadline(options, description, finish) {
  if (options.timeoutMs === undefined) return undefined
  return setTimeout(() => finish(new Error(`timed out waiting for ${description}`)), options.timeoutMs)
}

// Events reduce latency; repeated reads are the correctness path on every platform. A process that ends right after
// publishing, or a deadline that comes before the next read, gets one last look before the wait fails.
export function fileEvent(directory, complete, options = {}) {
  let resolve, reject, watcher, timer, deadline, settled = false
  let unobserve = () => {}, unaborted = () => {}
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  const close = () => { settled = true; watcher?.close(); watcher = undefined; clearInterval(timer); clearTimeout(deadline); unobserve(); unaborted() }
  const finish = error => {
    if (settled) return
    close()
    if (error) reject(error); else resolve()
  }
  const inspect = () => {
    if (settled) return
    try { if (complete()) finish() } catch (error) { finish(error) }
  }
  const giveUp = error => { inspect(); finish(error) }
  const description = options.description ?? `condition in ${directory}`
  try {
    watcher = watch(directory, { recursive: options.recursive ?? false }, inspect)
    watcher.on('error', finish)
    timer = setInterval(inspect, options.pollMs ?? FILE_EVENT_POLL_MS)
    deadline = publicationDeadline(options, description, giveUp)
    unobserve = observeProcess(options.child, description, giveUp)
    unaborted = observeAbort(options.signal, description, finish)
    if (settled) close()
    else inspect()
  } catch (error) { finish(error) }
  return { promise, close }
}
