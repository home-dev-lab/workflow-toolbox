import { appendFileSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { classifyMandate } from '../autonomy-mandate.mjs'
import { runObserverLane, buildObserverPrompt, observerLaneInputBytes } from '../observer-lane.mjs'
import { resolveQueueSnapshotPath } from '../queue-snapshot-path.mjs'
import { expireMarker } from '../queue-gate-marker-expiry.mjs'
import { readTranscriptDelta } from '../transcript-delta.mjs'

function validQueueRecord(open, next) {
  return typeof open === 'number' && Number.isFinite(open) && open >= 0 && typeof next === 'string'
}

function readQueueSnapshot(stateDir, cwd, freshnessMs, now) {
  const resolved = resolveQueueSnapshotPath(stateDir, cwd)
  if (!resolved) return { kind: 'absent' }
  if (expireMarker('queue', resolved.path, now, { queueFreshnessMs: freshnessMs }).expired) return { kind: 'stale' }
  const parsed = JSON.parse(readFileSync(resolved.path, 'utf8'))
  const at = parsed?.at
  const open = parsed?.open
  const next = parsed?.next
  if (typeof at !== 'number' || !Number.isFinite(at)) return { kind: 'malformed' }
  if (now - at > freshnessMs) return { kind: 'stale' }
  if (!validQueueRecord(open, next)) {
    return { kind: 'malformed' }
  }
  return { kind: 'known', open, next: next.trim(), at, ancestor: resolved.ancestor }
}

function hasInflightDelegation(subagentsDir, cutoffMs) {
  try {
    for (const entry of readdirSync(subagentsDir)) {
      if (!entry.endsWith('.jsonl')) continue
      if (statSync(path.join(subagentsDir, entry)).mtimeMs >= cutoffMs) return true
    }
  } catch {
    return false
  }
  return false
}

function renderMessage(lines) {
  return lines.filter(Boolean).slice(0, 3).join('\n')
}

function writeSpoolMessage(spoolDir, body, now) {
  mkdirSync(spoolDir, { recursive: true })
  // Filename collision suffix only; it is never a credential or authorization token.
  // eslint-disable-next-line sonarjs/pseudo-random
  const base = `${now()}-${process.pid}-${Math.random().toString(16).slice(2, 10)}`
  const tempPath = path.join(spoolDir, `.${base}.tmp`)
  const finalPath = path.join(spoolDir, `${base}.txt`)
  writeFileSync(tempPath, `${body}\n`, 'utf8')
  renameSync(tempPath, finalPath)
}

function writeCostRecord(logPath, record) {
  mkdirSync(path.dirname(logPath), { recursive: true })
  appendFileSync(logPath, `${JSON.stringify(record)}\n`, 'utf8')
}

function transcriptIsQuiet(transcriptPath, delta, quietMs, now) {
  const current = statSync(transcriptPath)
  return current.size === delta.watermark
    && current.mtimeMs === delta.transcriptMtimeMs
    && now() - current.mtimeMs >= quietMs
}

function createLaneLock(statePath, timeoutMs, now) {
  mkdirSync(path.dirname(statePath), { recursive: true })
  const lockPath = `${statePath}.lock`
  const createLock = () => mkdirSync(lockPath)
  try {
    createLock()
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error
    try {
      if (now - statSync(lockPath).mtimeMs <= timeoutMs + 10_000) return null
      rmSync(lockPath, { recursive: true, force: true })
      createLock()
    } catch {
      return null
    }
  }
  return () => rmSync(lockPath, { recursive: true, force: true })
}

function previousLaneCall(statePath) {
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf8'))
    const previous = Number.isFinite(parsed?.lastCallAt) ? parsed.lastCallAt : null
    if (previous === null) throw new Error('lane rate state is malformed')
    return previous
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
    return null
  }
}

function acquireLaneLease(statePath, intervalMs, timeoutMs, now) {
  const release = createLaneLock(statePath, timeoutMs, now)
  if (!release) return null
  try {
    const previous = previousLaneCall(statePath)
    if (previous !== null && now - previous < intervalMs) {
      release()
      return null
    }
    const tempPath = `${statePath}.${process.pid}.tmp`
    writeFileSync(tempPath, `${JSON.stringify({ lastCallAt: now })}\n`, 'utf8')
    renameSync(tempPath, statePath)
    return { release }
  } catch (error) {
    release()
    throw error
  }
}

function readDelta(context) {
  const { config, state, writeError } = context
  try {
    const delta = readTranscriptDelta(config.transcriptPath, state.watermark, config.maxDeltaBytes)
    if (!delta.lastRecordDegradedReason) return delta
    writeError(`WT_OBSERVER DEGRADED: ${delta.lastRecordDegradedReason} at ${config.transcriptPath}`)
  } catch (error) {
    writeError(`WT_OBSERVER DEGRADED: transcript unreadable at ${config.transcriptPath} (${error instanceof Error ? error.message : String(error)})`)
  }
  return null
}

function readQueue(context, now) {
  const { config, writeError } = context
  try {
    return readQueueSnapshot(config.stateDir, config.projectDir, 120 * 60_000, now)
  } catch (error) {
    writeError(`WT_OBSERVER DEGRADED: queue snapshot unreadable (${error instanceof Error ? error.message : String(error)})`)
    return { kind: 'malformed' }
  }
}

function isQuiet(context, delta) {
  const { config, writeError } = context
  if (delta.lastRealRecordType !== 'assistant') return false
  try {
    return transcriptIsQuiet(config.transcriptPath, delta, config.idleMs, context.now)
  } catch (error) {
    writeError(`WT_OBSERVER DEGRADED: transcript could not be rechecked at ${config.transcriptPath} (${error instanceof Error ? error.message : String(error)})`)
    return false
  }
}

function reportPrematureStop(context, delta, mandate, queue, now) {
  const { config, state } = context
  const transcriptQuiet = isQuiet(context, delta)
  const prematureStop = delta.lastRealRecordType === 'assistant'
    && transcriptQuiet
    && mandate.kind === 'live'
    && queue.kind === 'known'
    && queue.open > 0
    && !hasInflightDelegation(config.subagentsDir, now - 3 * 60_000)
  if (!prematureStop) return false
  const key = `${delta.watermark}:${mandate.declaredAtMs}:${queue.at}:${queue.next}`
  if (key !== state.lastPrematureKey) {
    writeSpoolMessage(config.spoolDir, renderMessage([
      'Observer: possible premature stop while open work remains.',
      `Card: ${nextWorkLabel(queue)}`,
    ]), context.now)
    state.lastPrematureKey = key
  }
  return true
}

function nextWorkLabel(queue) {
  return queue.next || `${queue.open} open item(s)`
}

function readIndex(context) {
  const { config, writeError } = context
  try {
    const indexText = readFileSync(config.indexPath, 'utf8')
    if (!indexText.trim()) throw new Error('index is empty')
    return indexText
  } catch (error) {
    writeError(`WT_OBSERVER DEGRADED: lesson index unreadable at ${config.indexPath} (${error instanceof Error ? error.message : String(error)})`)
    return null
  }
}

function acquireLease(context, now) {
  const { config, writeError } = context
  try {
    return acquireLaneLease(config.laneState, config.laneIntervalMs, (config.timeoutSeconds + 5) * 1000, now)
  } catch (error) {
    writeError(`WT_OBSERVER DEGRADED: lane rate state unreadable at ${config.laneState} (${error instanceof Error ? error.message : String(error)})`)
    return null
  }
}

function callLane(context, prompt, lease) {
  const { config } = context
  try {
    return context.runLane({
      projectDir: config.projectDir,
      prompt,
      timeoutSeconds: config.timeoutSeconds,
      model: config.observerModel,
      binPath: config.observerBin,
    })
  } catch (error) {
    return { outcome: { kind: 'error', reason: error instanceof Error ? error.message : String(error) }, usage: null }
  } finally {
    lease.release()
  }
}

function recordCost(context, prompt, lane, laneTrigger, now) {
  const { config, writeError } = context
  try {
    writeCostRecord(config.costLog, {
      timestamp: new Date(now).toISOString(),
      inputBytes: observerLaneInputBytes(prompt),
      tokens: lane.usage ?? null,
      outcome: lane.outcome.kind,
      trigger: laneTrigger,
    })
  } catch (error) {
    writeError(`WT_OBSERVER DEGRADED: cost log unwritable at ${config.costLog} (${error instanceof Error ? error.message : String(error)})`)
  }
}

function consultLane(context, delta, indexText, lease, now) {
  const { config, state, writeError } = context
  const prompt = buildObserverPrompt({ indexText, deltaText: delta.deltaText })
  const laneTrigger = [...state.accumulatedTriggers].join(',')
  state.accumulatedTriggers.clear()
  const lane = callLane(context, prompt, lease)
  recordCost(context, prompt, lane, laneTrigger, now)
  if (lane.outcome.kind === 'error') {
    writeError(`WT_OBSERVER DEGRADED: ${lane.outcome.reason}`)
    return
  }
  state.watermark = delta.watermark
  if (lane.outcome.kind !== 'finding') return
  writeSpoolMessage(config.spoolDir, renderMessage([
    `Observer: ${lane.outcome.observation}`,
    `Fiche: ${lane.outcome.fiche}`,
    delta.truncated ? `Evidence: ${lane.outcome.evidence} [delta truncated]` : `Evidence: ${lane.outcome.evidence}`,
  ]), context.now)
}

async function runPass(context, trigger) {
  const { config, state } = context
  const now = context.now()
  const delta = readDelta(context)
  if (!delta) return
  const freshnessMs = config.mandateFreshnessMinutes * 60_000
  const mandate = classifyMandate(config.mandatePath, freshnessMs, now, config.sessionId)
  expireMarker('mandate', config.mandatePath, now, { mandateFreshnessMs: freshnessMs })
  const queue = readQueue(context, now)
  if (reportPrematureStop(context, delta, mandate, queue, now)) return
  state.lastPrematureKey = ''
  if (!delta.deltaText.trim()) {
    state.watermark = delta.watermark
    return
  }
  const indexText = readIndex(context)
  if (indexText === null) return
  state.accumulatedTriggers.add(trigger)
  const lease = acquireLease(context, now)
  if (!lease) return
  consultLane(context, delta, indexText, lease, now)
}

async function triggerPass(context, trigger) {
  const { state } = context
  if (state.running) {
    state.pending = true
    state.pendingTrigger = state.pendingTrigger ? `${state.pendingTrigger},${trigger}` : trigger
    return
  }
  state.running = true
  try {
    await runPass(context, trigger)
  } finally {
    state.running = false
    if (state.pending) {
      state.pending = false
      const nextTrigger = state.pendingTrigger || 'pending'
      state.pendingTrigger = ''
      await triggerPass(context, nextTrigger)
    }
  }
}

// Each observer owns its watermark and pending pass; the rate file remains shared.
// The lane is synchronous, matching runObserverLane's existing contract.
/** @knipTestSeam Imported by wt-observer.test.ts to drive a pass with an injected clock and lane double. */
export function createObserverPass(config, { now = Date.now, runLane = runObserverLane, writeError = console.error } = {}) {
  const context = {
    config, now, runLane, writeError,
    state: { watermark: 0, lastPrematureKey: '', accumulatedTriggers: new Set(), running: false, pending: false, pendingTrigger: '' },
  }
  return (trigger) => triggerPass(context, trigger)
}

function nonnegativeNumber(value) {
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 ? number : null
}

/** @knipTestSeam Imported by wt-observer.test.ts to pin the idle and lane-interval bounds. */
export function observerTimingConfig(env, pollSeconds) {
  const laneMinutes = nonnegativeNumber(env.WT_OBSERVER_LANE_INTERVAL_MINUTES) ?? 30
  const idleMinutes = Math.max(5, pollSeconds / 60, nonnegativeNumber(env.WT_OBSERVER_IDLE_MINUTES) ?? 0)
  return { laneIntervalMs: laneMinutes * 60_000, idleMs: idleMinutes * 60_000 }
}

export function createConfiguredObserverPass(config, { env, pollSeconds }, dependencies, createPass = createObserverPass) {
  return createPass({ ...config, ...observerTimingConfig(env, pollSeconds) }, dependencies)
}

export function observerCliPassInputs(args, env, config) {
  return {
    config: {
      ...config,
      maxDeltaBytes: Number(env.WT_OBSERVER_MAX_DELTA_BYTES || 12_000),
      timeoutSeconds: Number(env.WT_OBSERVER_TIMEOUT_SECONDS || 45),
      mandateFreshnessMinutes: Number(env.WT_AUTONOMY_WATCH_MANDATE_FRESHNESS_MINUTES || 480),
    },
    timing: { env, pollSeconds: args.pollSeconds },
  }
}
