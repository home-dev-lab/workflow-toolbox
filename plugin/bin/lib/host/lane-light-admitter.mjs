import * as fs from 'node:fs'
import { spawn } from 'node:child_process'
import { isAbsolute, join } from 'node:path'

const PROCESS_STATE = { journalFailed: false }
let journalSequence = 0
const DEFAULTS = {
  fs, spawn, clock: { now: () => Date.now(), setTimeout, clearTimeout },
  getuid: () => process.getuid?.(), pid: process.pid,
  stderr: (line) => process.stderr.write(line),
  processState: PROCESS_STATE,
}
const OUTPUT_LIMIT = 64 * 1024
const STDERR_LIMIT = 2048

function trustedFile(file, uid, io) {
  trustedStat(io.statSync(file), uid)
}

function trustedStat(stat, uid) {
  if (!stat.isFile()) throw new Error('not a regular file')
  if (stat.uid !== uid) throw new Error('wrong owner')
  if (stat.mode & 0o022) throw new Error('group/world writable')
}

function readSwitch(file, uid, io) {
  const constants = io.constants ?? fs.constants
  if (!constants.O_NOFOLLOW) {
    if (io.lstatSync(file).isSymbolicLink()) throw new Error('symbolic link')
    trustedFile(file, uid, io)
  }
  const fd = io.openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    trustedStat(io.fstatSync(fd), uid)
    return io.readFileSync(fd, 'utf8')
  } finally { io.closeSync(fd) }
}

function configTimeout(value = 10) {
  if (!Number.isInteger(value) || value < 1 || value > 60) throw new Error('timeoutS must be an integer from 1 to 60')
  return value
}

function validateConfig(config, uid, io) {
  if (config?.version !== 1) throw new Error('version must be 1')
  if (typeof config.command !== 'string' || !isAbsolute(config.command)) throw new Error('command must be absolute')
  if (!Array.isArray(config.args) || !config.args.every((arg) => typeof arg === 'string')) throw new Error('args must be strings')
  const timeoutS = configTimeout(config.timeoutS)
  trustedFile(config.command, uid, io)
  io.accessSync(config.command, fs.constants.X_OK)
  return { ...config, timeoutS }
}

export function readLightAdmitterConfig(root, deps = {}) {
  const { fs: io, getuid } = { ...DEFAULTS, ...deps }
  const file = join(root, 'light-admitter.json')
  try {
    const uid = getuid()
    if (!Number.isInteger(uid)) throw new Error('broker uid unavailable')
    let source
    try { source = readSwitch(file, uid, io) } catch (error) {
      return error.code === 'ENOENT' ? { off: true } : { invalid: String(error.message) }
    }
    return { config: validateConfig(JSON.parse(source), uid, io) }
  } catch (error) { return { invalid: String(error.message) } }
}

export function createLightAdmissionJournal({ root, label, deps = {} }) {
  const { fs: io, clock, pid, stderr, processState } = { ...DEFAULTS, ...deps }
  const directory = join(root, 'light-admission.d')
  const file = join(directory, `${pid}-${clock.now()}-${++journalSequence}.jsonl`)
  const journal = (event, details = {}) => {
    if (processState.journalFailed) return false
    try {
      io.mkdirSync(directory, { recursive: true, mode: 0o700 })
      io.appendFileSync(file, `${JSON.stringify({ ts: clock.now(), event, label, ...details })}\n`, { flag: 'a', mode: 0o600 })
      return true
    } catch {
      processState.journalFailed = true
      stderr('workflow-toolbox: light admitter disabled after journal append failure; repair journal storage and restart the broker\n')
      return false
    }
  }
  journal.failed = () => processState.journalFailed
  return journal
}

function signalChild(state, signal) {
  if (state.exited || !state.child.pid) return
  try { state.child.kill(signal) } catch { /* Exit can race signal delivery. */ }
}

function scheduleTermination(state, delay) {
  if (state.exited || !state.child.pid) return
  const terminate = () => {
    signalChild(state, 'SIGTERM')
    if (!state.exited) state.killTimer = state.deps.clock.setTimeout(() => signalChild(state, 'SIGKILL'), 5000)
  }
  if (delay === 0) terminate()
  else state.termTimer = state.deps.clock.setTimeout(terminate, delay)
}

function releaseChild(state, delay) {
  state.detachCancellation?.()
  if (state.released) return true
  state.released = true
  try { state.child.stdin?.end() } catch { /* A closed stdin already releases the hold. */ }
  if (!state.exited) scheduleTermination(state, delay)
  return true
}

function cancelChild(state) {
  if (state.cancelled || state.released) return
  state.cancelled = true
  state.released = true
  if (state.exited) state.child.stdin.end()
  else scheduleTermination(state, 0)
}

function childExited(state, code, signal) {
  if (state.exited) return
  state.exited = true
  state.exit = code ?? signal
  state.deps.clock.clearTimeout(state.termTimer)
  state.deps.clock.clearTimeout(state.killTimer)
  state.deps.clock.clearTimeout(state.answerTimer)
  if (state.cancelled) { state.child.stdin.end(); state.detachCancellation?.() }
  if (!state.settled) state.finish({ admitted: false, reason: state.cancelled ? 'cancelled' : 'exit before answer', queued: state.cancelled })
  if (state.admitted && !state.released) state.exitCallback?.(state.exit)
}

function admissionHold(state) {
  return {
    release: () => releaseChild(state, 10_000),
    cancel: () => { cancelChild(state); state.detachCancellation?.(); return true },
    accept: () => state.detachCancellation?.(),
    onExit: (callback) => {
      state.exitCallback = callback
      if (state.exited && !state.released) callback(state.exit)
    },
    stderr: () => state.stderr.toString('utf8'),
  }
}

function answerLine(state, line) {
  if (state.deps.clock.now() >= state.deadline) {
    state.finish({ admitted: false, reason: 'timeout' }); return
  }
  const match = /^ADMITTED ([A-Za-z0-9._-]{1,64})$/.exec(line)
  if (match) {
    state.admitted = true
    state.id = match[1]
    state.finish({ admitted: true, id: match[1], hold: admissionHold(state) })
    return
  }
  const queue = /^QUEUE (.{0,200})$/u.exec(line)
  state.finish({ admitted: false, reason: queue ? queue[1] : 'invalid answer', queued: Boolean(queue) })
}

function childStreamError(state, source, error) {
  const reason = `${source} error: ${error.message}`
  if (!state.settled) { state.finish({ admitted: false, reason }); return }
  if (state.streamError) return
  state.streamError = reason
  state.onError?.(reason, state.id)
}

function attachCancellation(state, signal) {
  if (!signal) return
  const cancel = () => {
    cancelChild(state)
    state.finish({ admitted: false, reason: 'cancelled', queued: true })
  }
  state.detachCancellation = () => signal.removeEventListener('abort', cancel)
  signal.addEventListener('abort', cancel, { once: true })
  if (signal.aborted) cancel()
}

function readAnswer(state, chunk) {
  // Later output is drained without retaining any bytes; the first line is bounded too.
  if (state.settled) return
  const bytes = Buffer.from(chunk)
  const newline = bytes.indexOf(10)
  const part = newline < 0 ? bytes : bytes.subarray(0, newline)
  if (state.buffer.length + part.length > OUTPUT_LIMIT) {
    state.finish({ admitted: false, reason: 'answer exceeds 64 KiB' }); return
  }
  state.buffer = Buffer.concat([state.buffer, part])
  if (newline >= 0) answerLine(state, state.buffer.toString('utf8'))
}

function childProcessError(state, error) {
  const reason = `${state.child.pid ? 'child' : 'spawn'} error: ${error.message}`
  if (!state.childError) {
    state.childError = true
    state.onError?.(reason, state.id)
  }
  if (!state.cancelled && !state.settled) state.finish({ admitted: false, reason })
  if (!state.child.pid) childExited(state, null, 'spawn error')
}

function attachChild(state, config, label, request, signal) {
  const { child, deps } = state
  child.on('error', (error) => childProcessError(state, error))
  child.once('exit', (code, signal) => childExited(state, code, signal))
  child.once('close', (code, signal) => childExited(state, code, signal))
  if (!child.stdin || !child.stdout || !child.stderr) {
    state.finish({ admitted: false, reason: 'spawn error: missing stdio', errorPending: true }); return
  }
  child.stdout.on('data', (chunk) => readAnswer(state, chunk))
  child.stderr.on('data', (chunk) => {
    state.stderr = Buffer.concat([state.stderr, Buffer.from(chunk)]).subarray(-STDERR_LIMIT)
  })
  child.stdin.on('error', (error) => childStreamError(state, 'stdin', error))
  child.stdout.on('error', (error) => childStreamError(state, 'stdout', error))
  child.stderr.on('error', (error) => childStreamError(state, 'stderr', error))
  child.stdout.on('end', () => {
    if (!state.settled) state.finish({ admitted: false, reason: 'stdout ended before answer' })
  })
  state.answerTimer = deps.clock.setTimeout(() => state.finish({ admitted: false, reason: 'timeout' }), config.timeoutS * 1000)
  child.stdin.write(`${JSON.stringify({ version: 1, label, argv: request.argv, waitS: request.waitS ?? null })}\n`)
  attachCancellation(state, signal)
}

export function requestLightAdmission({ config, label, request, signal, onError, deps = {} }) {
  const dependencies = { ...DEFAULTS, ...deps }
  return new Promise((resolve) => {
    const state = { deps: dependencies, buffer: Buffer.alloc(0), stderr: Buffer.alloc(0), onError,
      deadline: dependencies.clock.now() + config.timeoutS * 1000 }
    state.finish = (result) => {
      if (state.settled) return
      state.settled = true
      dependencies.clock.clearTimeout(state.answerTimer)
      if (!result.admitted) {
        if (!state.cancelled) releaseChild(state, 0)
        result.diagnostic = state.stderr.toString('utf8')
      }
      resolve(result)
    }
    try {
      state.child = dependencies.spawn(config.command, config.args, { shell: false, stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (error) { resolve({ admitted: false, reason: `spawn error: ${error.message}` }); return }
    try { attachChild(state, config, label, request, signal) } catch (error) {
      state.finish({ admitted: false, reason: `request error: ${error.message}` })
    }
  })
}

function journalAdmission(journal, result, clock) {
  if (!journal('admitted', { id: result.id })) {
    result.hold.cancel()
    journal('admitter-error', { reason: 'admitted journal write failed' })
    journal('queued', { reason: 'admitted journal write failed' })
    return { admitted: false, reason: 'admitted journal write failed' }
  }
  const started = clock.now()
  const original = result.hold.release
  result.hold.onExit((exit) => journal('admitter-exited-while-held', { id: result.id, exit, reason: result.hold.stderr() }))
  let released = false
  const recordRelease = (reason) => {
    if (!released) journal('released', { id: result.id, heldMs: clock.now() - started, reason })
    released = true
  }
  const cancel = result.hold.cancel
  result.hold.release = () => { recordRelease(result.hold.stderr()); return original() }
  result.hold.cancel = () => { recordRelease('cancelled'); return cancel() }
  return result
}

function recordAdmissionResult(journal, result, clock, signal) {
  const recorded = journalAdmission(journal, result, clock)
  if (recorded.admitted && signal?.aborted) recorded.hold.cancel()
  return recorded
}

function eligibleLightRequest(request) {
  return request.light === true && !request.offload
}

function journalQueuedResult(journal, result, errorReported) {
  journal('queued', { reason: result.reason })
  if ((!result.queued || result.diagnostic) && !errorReported && !result.errorPending) {
    journal('admitter-error', { reason: result.diagnostic || result.reason })
  }
}

export function createLightAdmitter({ root, label = '', deps = {} }) {
  const dependencies = { ...DEFAULTS, ...deps }
  const journal = createLightAdmissionJournal({ root, label, deps: dependencies })
  let warned = false
  return async (request, signal) => {
    if (!eligibleLightRequest(request) || journal.failed()) return { admitted: false }
    const selection = readLightAdmitterConfig(root, dependencies)
    if (selection.off) return { admitted: false }
    if (selection.invalid) {
      if (!warned) {
        warned = true
        dependencies.stderr(`workflow-toolbox: light admitter config invalid: ${selection.invalid}; repair or remove ${join(root, 'light-admitter.json')}\n`)
        journal('config-invalid', { reason: selection.invalid })
      }
      return { admitted: false, reason: selection.invalid }
    }
    let errorReported = false
    const onError = (reason, id) => { errorReported = true; journal('admitter-error', { id, reason }) }
    const result = await requestLightAdmission({ config: selection.config, label, request, signal, deps: dependencies, onError })
    if (result.admitted) return recordAdmissionResult(journal, result, dependencies.clock, signal)
    journalQueuedResult(journal, result, errorReported)
    return result
  }
}
