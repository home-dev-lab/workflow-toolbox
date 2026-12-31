#!/usr/bin/env node
// Quota watcher for the Monitor tool (persistent: true), shipped as a plugin monitor.
//
// WHAT IT WATCHES: the account's seven-day and optional five-hour usage windows, via a
// PROBE script. Each window is watched on its own: one the probe does not report is said once,
// in words, keeps its history, and never blinds the other. A probe is BUNDLED (`wt-quota-probe.mjs`, same directory); a user probe at `<configDir>/scripts/quota-usage.mjs` takes precedence when it
// exists, and `--probe` overrides both.
//
// WHY BUNDLING IT IS THE RIGHT CALL, AND WHAT IT COSTS. An earlier version of
// this header claimed the probe could not be shipped because reading real usage
// "depends on internal state that varies by install and by account". That was
// wrong, and wrong in the direction that makes a reader give up: what varies is
// read AT RUNTIME (the active `CLAUDE_CONFIG_DIR`, its credentials), which is
// exactly what makes the probe portable rather than what prevents it.
//
// The real cost is different and worth stating plainly: the usage endpoint is
// NOT publicly documented by Anthropic. It can change or disappear without
// notice, and bundled, it then breaks for every user at once instead of for one.
// That is the accepted trade — a watcher nobody can arm helps no one. The probe
// reads credentials, never writes them, and never prints the token.
//
// If the probe is missing, this
// script fails LOUD at startup (exit 1, one stdout line) rather than running
// silently with nothing to report — an armed-but-blind watcher is exactly the
// failure this file exists to avoid.
//
// WHY A MONITOR AND NOT A REMINDER: during a long delegated arc the main
// session takes almost no turns of its own, so any per-turn ambient quota
// line goes stale while subagents keep spending — the wall can arrive with no
// warning. This watcher polls independently of the session's own turns.
// Model-token cost: zero, it is a script.
//
// If the session's global config is unreadable, missing, invalid, or has no
// `oauthAccount.accountUuid`, this watcher cannot tell a window RESET apart
// from an ACCOUNT SWITCH. In that case a drop is reported as
// "QUOTA DROP ... cause undetermined (reset or account change)", and the
// state is simply re-baselined — it does not claim to know more than it does.
//
// SESSION ENVIRONMENT: the watcher is assumed to be launched from the session's own
// environment. An inherited WT_SESSION_CONFIG_DIR_SET of exactly '0' or '1' wins over
// CLAUDE_CONFIG_DIR presence; the same decision selects the fingerprint and reaches
// the child probe. Unlike the private probe, this watcher does not inspect ancestor
// environments: no cross-platform ancestor-environment reader is available here.
// A decisive ancestor that disagrees with the launch environment remains unsupported.
//
// SHARED CACHE + BACKOFF (added after a live 429 was observed on this
// machine). Before this, every poll hit the usage endpoint live, with no
// coordination between this watcher, other watchers (one per session), and
// the private per-turn hook that ALSO probes the same endpoint. Several of
// those running against the same account is enough independent traffic to
// trip the endpoint's own rate limit. Now: a fresh reading in the shared
// cache named for the session's cache key (same names and format the per-turn
// hook uses) is used instead of a live call. Live login readings refill the login
// cache; token-account files remain hook-owned — see `lib/quota-cache.mjs`. A failed or
// rate-limited probe backs off with a growing, capped interval instead of
// retrying at the same cadence that got it rate-limited — see
// `lib/quota-backoff.mjs`. Neither change touches the property that already
// held: the watcher never goes permanently silent; it keeps polling and
// recovers on its own as soon as a probe (or the cache) succeeds again.

import { spawn } from 'node:child_process'
import { retainProcessOwner } from './lib/host/process-signal-boundary.mjs'
import { existsSync, readFileSync, writeFileSync, writeSync, appendFileSync } from 'node:fs'
import { readTranscriptTail } from './lib/transcript-read.mjs'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { basename, dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { readQuotaCache, writeQuotaCacheAtomic, quotaCachePathFor, statedCacheKey } from './lib/quota-cache.mjs'
import { computeBackoffMs } from './lib/quota-backoff.mjs'
import { computeWatcherCacheToleranceMs } from './lib/quota-cache-tolerance.mjs'
import { isUsableReading, missingWindows, windowsInWords } from './lib/quota-window-completeness.mjs'
import { classifyQuotaDrop, resetsAtToMs } from './lib/quota-drop.mjs'
import { handleHelpFlag } from './lib/cli-help.mjs'
import { effectiveModel, fetchProxyUsage, normalizeProxyUsage, resolveRoute } from './lib/quota-route.mjs'
import { relaySkipLine } from './lib/session-role.mjs'

const DEFAULT_THRESHOLDS = '80,90,95'
const DEFAULT_POLL_SECONDS = 300
const DEFAULT_TIMEOUT_SECONDS = 60
const DEFAULT_MIN_DROP_POINTS = 5

const HELP = `wt-quota-watch — poll the account's seven-day and optional five-hour usage windows
(each watched on its own; one the probe does not report is named once) and emit only on
threshold crossing (80/90/95 default, ascending) and on RESET. Meant to be armed as a
persistent Monitor. Model-token cost: zero, it is a script.

Options:
  --thresholds <csv>  ascending percent thresholds to cross (default: ${DEFAULT_THRESHOLDS})
  --poll <seconds>    poll interval (default ${DEFAULT_POLL_SECONDS})
  --timeout <seconds> probe subprocess timeout, must be < --poll (default ${DEFAULT_TIMEOUT_SECONDS})
  --min-drop <points> minimum non-reset drop and threshold hysteresis (0 to 100, default ${DEFAULT_MIN_DROP_POINTS})
  --probe <path>      override the probe script (default: user config probe, else bundled)
  --help, -h          print this text and exit 0
`
const MAX_PROBE_OUTPUT_BYTES = 64 * 1024
const MAX_TIMER_SECONDS = Math.floor(0x7fffffff / 1000)
const MINUTE_MS = 60 * 1000
const HOUR_MS = 60 * MINUTE_MS
const DEGRADED_REMINDER_STEPS_MS = [5 * MINUTE_MS, 15 * MINUTE_MS, 45 * MINUTE_MS]
const SESSION_CONFIG_DIR_SET = ['0', '1'].includes(process.env.WT_SESSION_CONFIG_DIR_SET)
  ? process.env.WT_SESSION_CONFIG_DIR_SET === '1'
  : Boolean(process.env.CLAUDE_CONFIG_DIR)
const SESSION_HOME = homedir()
const CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR || join(SESSION_HOME, '.claude')
const ROUTE = resolveRoute(process.env)
const USER_PROBE = join(CONFIG_DIR, 'scripts', 'quota-usage.mjs')
const BUNDLED_PROBE = join(dirname(fileURLToPath(import.meta.url)), 'wt-quota-probe.mjs')
// Account-keyed names and format match the per-turn hook. Only login is refillable:
// token files belong to the hook and are also used to detect per-turn activity.
function probeAccountKey(data) {
  if (data?.accountKey == null && process.env.CLAUDE_CODE_OAUTH_TOKEN) return null
  return data?.accountKey ?? 'login'
}

// Pool login names identify the account, but the hook still caches them under login.
function sessionCacheKey(accountKey) {
  return process.env.CLAUDE_CODE_OAUTH_TOKEN ? accountKey : 'login'
}

// What the reading states about itself wins over this process's environment: the harness does not hand the session's
// token to this watcher, while the probe finds it on the session process. Inferring 'login' from the missing variable
// filed another account's reading as the login's, for every session of the config dir. A token named as the reading's
// identity wins over every label: that credential measured it, so it is never the login's.
function readingCacheKey(data) {
  if (typeof data?.identity === 'string' && TOKEN_IDENTITY.test(data.identity)) return data.identity
  return statedCacheKey(data) ?? sessionCacheKey(probeAccountKey(data))
}

const TOKEN_IDENTITY = /^token-[0-9a-f]{12}$/

/**
 * Whether a stored reading was measured on the watched account: `cacheKey` for a token, the saved login's `fingerprint`
 * otherwise. It must carry that login's fingerprint, then the `identity` it states decides. A file name, a label or the
 * login fingerprint proves less: a writer can file another account's figures under them. A reading without `identity`
 * (the bundled probe states none) is refused as soon as one of its labels names another account.
 */
function isWatchedAccountReading(data, cacheKey, fingerprint) {
  if (data?.accountFingerprint !== fingerprint) return false
  if (data.identity != null) return data.identity === (cacheKey === 'login' ? fingerprint : cacheKey)
  return [data.accountKey, data.sourceAccountKey].every((label) => label == null || label === cacheKey)
}

async function readAccountCache(state) {
  const cacheKey = state.cacheKey
  if (!state.hasReading || cacheKey === null) return null
  // A refreshed partial cache must not postpone discovery of an unreported window forever.
  if (state.liveMissing && Date.now() - state.lastLiveAt >= WATCHER_CACHE_TOLERANCE_MS) return null
  try {
    const fingerprint = readAccountFingerprint(CONFIG_DIR)
    const cached = await readQuotaCache(quotaCachePathFor(CONFIG_DIR, cacheKey), WATCHER_CACHE_TOLERANCE_MS, CONFIG_DIR, cacheKey)
    // A cache key selects a file, not the account currently logged in. Require a fingerprint
    // recorded with the reading, stable across the cache read; unknown identity probes live.
    if (!fingerprint || !isWatchedAccountReading(cached?.data, cacheKey, fingerprint) || readAccountFingerprint(CONFIG_DIR) !== fingerprint) return null
    // The reading belongs to the identity compared around the read: never a later, separate read.
    return { ...cached, data: { ...cached.data, accountKey: state.accountKey, cacheKey }, fingerprint }
  } catch { return null /* unsafe key or cache error: continue with a live probe */ }
}

/** Stamp a live login reading with the identity read on BOTH sides of the probe (null when unknown). */
async function refillLoginCache(data, boundFingerprint) {
  const cacheKey = readingCacheKey(data)
  if (cacheKey !== 'login') return
  if (data.identity != null && data.identity !== boundFingerprint) return // measured on another login, or on one not known to be ours
  try {
    await writeQuotaCacheAtomic(quotaCachePathFor(CONFIG_DIR, cacheKey), { ...data, accountKey: cacheKey, accountFingerprint: boundFingerprint }, CONFIG_DIR, cacheKey)
  } catch { /* best effort: cache errors must never stop live monitoring */ }
}

/**
 * The identity a live reading is attributed to. The login identity is read before the probe and
 * again after it; the caller discards the reading when the two differ. A probe that declares another
 * config dir (or none) keeps that dir's identity, read once, as before.
 */
function liveReadingFingerprint(sourceData, boundFingerprint) {
  return sourceData?.configDir === CONFIG_DIR ? boundFingerprint : readAccountFingerprint(sourceData?.configDir)
}

function accountChanged(state, data, currentFingerprint) {
  const key = probeAccountKey(data)
  const changed = state.accountKey !== key || (state.fingerprint !== null && currentFingerprint !== null && state.fingerprint !== currentFingerprint)
  state.accountKey = key
  state.cacheKey = readingCacheKey(data)
  return changed
}
const WINDOWS = [
  { key: 'five_hour', label: '5h' },
  { key: 'seven_day', label: '7d' },
]

function writeLine(line) {
  process.stdout.write(`${line}\n`)
}

process.stdout.on('error', (error) => {
  // The notification channel is gone: continuing can report nothing.
  if (error?.code === 'EPIPE') process.exit(0)
})

// The probe's stderr is ARBITRARY text: it can contain a token, a signed URL,
// an authorization header. Echoing it verbatim into a notification writes it
// into a transcript — to the model and to disk. Mask anything long enough to
// plausibly be a secret before displaying it.
function redact(text) {
  return String(text)
    // any 16+ character run of token-like characters, hyphens/dots included:
    // excluding them let the prefix through (`sk-ant-XXXX` -> `sk-ant-XXXX <redacted>`).
    .replace(/[A-Za-z0-9_.-]*[A-Za-z0-9][A-Za-z0-9_.-]{15,}/g, (m) => (/\d/.test(m) && /[A-Za-z]/.test(m) ? '<redacted>' : m))
    .replace(/(bearer|token|authorization|api[-_ ]?key|secret)\s*[:=]?\s*\S+/gi, '$1 <redacted>')
    .replace(/[\r\n]+/g, ' ')
}

function usageError(message) {
  writeSync(1, `${message}\n`)
  process.exit(2)
}

function resolveProbePath(probeOverride) {
  if (probeOverride) {
    return { path: probeOverride, source: '--probe override' }
  }
  if (existsSync(USER_PROBE)) {
    return { path: USER_PROBE, source: 'user config probe' }
  }
  return { path: BUNDLED_PROBE, source: 'bundled probe' }
}

/** A usage percentage spans 0 to 100, so a larger minimum would silence every drop. */
function isValidMinDrop(value, points) {
  return value.trim() !== '' && Number.isFinite(points) && points >= 0 && points <= 100
}

// Consume the new value flag before the legacy parser, preserving all other option/value pairs.
function parseWatchArgs(argv) {
  handleHelpFlag(argv, HELP, {
    valueFlags: ['--thresholds', '--poll', '--probe', '--timeout', '--min-drop'],
    booleanFlags: [],
  })
  const rest = []
  const valueFlags = new Set(['--thresholds', '--poll', '--probe', '--timeout'])
  let minDrop = DEFAULT_MIN_DROP_POINTS
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--min-drop') {
      if (i + 1 >= argv.length) usageError('wt-quota-watch: missing value for --min-drop')
      const value = argv[++i]
      minDrop = Number(value)
      if (!isValidMinDrop(value, minDrop)) usageError(`wt-quota-watch: invalid --min-drop (0 to 100 points): ${value}`)
    } else {
      rest.push(arg)
      if (valueFlags.has(arg) && i + 1 < argv.length) rest.push(argv[++i])
    }
  }
  return { ...parseArgs(rest), minDrop }
}

function parseArgs(argv) {
  handleHelpFlag(argv, HELP, {
    valueFlags: ['--thresholds', '--poll', '--probe', '--timeout'],
    booleanFlags: [],
  })
  const relayLine = relaySkipLine('QUOTA WATCH')
  if (relayLine) {
    writeLine(relayLine)
    process.exit(0)
  }
  let thresholdsArg = DEFAULT_THRESHOLDS
  let poll = DEFAULT_POLL_SECONDS
  let timeout = DEFAULT_TIMEOUT_SECONDS
  let probeOverride = null

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--thresholds') {
      if (i + 1 >= argv.length) usageError('wt-quota-watch: missing value for --thresholds')
      thresholdsArg = argv[i + 1]
      i += 1
      continue
    }
    if (arg === '--poll') {
      if (i + 1 >= argv.length) usageError('wt-quota-watch: missing value for --poll')
      const parsed = Number.parseInt(argv[i + 1], 10)
      // poll=0 would spin a tight loop launching the probe process continuously.
      if (!Number.isFinite(parsed) || parsed < 5 || parsed > MAX_TIMER_SECONDS) usageError(`wt-quota-watch: invalid --poll (minimum 5s, maximum ${MAX_TIMER_SECONDS}s): ${argv[i + 1]}`)
      poll = parsed
      i += 1
      continue
    }
    if (arg === '--probe') {
      if (i + 1 >= argv.length) usageError('wt-quota-watch: missing value for --probe')
      probeOverride = argv[i + 1]
      i += 1
      continue
    }
    if (arg === '--timeout') {
      if (i + 1 >= argv.length) usageError('wt-quota-watch: missing value for --timeout')
      const parsed = Number.parseInt(argv[i + 1], 10)
      if (!Number.isFinite(parsed) || parsed < 1 || parsed > MAX_TIMER_SECONDS) usageError(`wt-quota-watch: invalid --timeout (minimum 1s, maximum ${MAX_TIMER_SECONDS}s): ${argv[i + 1]}`)
      timeout = parsed
      i += 1
      continue
    }
    usageError(`wt-quota-watch: unknown option: ${arg}`)
  }

  const thresholds = thresholdsArg
    .split(',')
    .map((value) => Number.parseInt(value.trim(), 10))
    .filter((value) => Number.isFinite(value))

  if (thresholds.length === 0) usageError(`wt-quota-watch: invalid --thresholds: ${thresholdsArg}`)

  if (timeout >= poll) usageError(`wt-quota-watch: invalid --timeout (${timeout}s must be lower than the ${poll}s poll)`)

  const probe = resolveProbePath(probeOverride)
  return { poll, timeout, probe, thresholds }
}

function runProbe(probePath, timeoutMs) {
  return new Promise((resolve) => {
    // stderr is CAPTURED, not discarded: the probe writes the real reason for
    // a failure there (missing or expired credentials). Discarding it turns a
    // named failure into a mystery, and the reader looks in the wrong place.
    //
    // CLAUDE_CONFIG_DIR is PINNED, not inherited, even though the child would inherit
    // the same value today: this watcher's own CONFIG_DIR is itself read from
    // process.env at startup, so pinning here means the cache path (derived
    // from CONFIG_DIR) and the probe's TARGET can never independently drift apart —
    // the exact divergence that let a foreign reading reach the cache in the first place.
    const child = spawn(process.execPath, [probePath], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, CLAUDE_CONFIG_DIR: CONFIG_DIR, WT_SESSION_CONFIG_DIR_SET: SESSION_CONFIG_DIR_SET ? '1' : '0' },
    })

    let stdout = ''
    let stderr = ''
    let timedOut = false

    const appendCapped = (text, chunk) => {
      if (Buffer.byteLength(text) >= MAX_PROBE_OUTPUT_BYTES) return text
      const remaining = MAX_PROBE_OUTPUT_BYTES - Buffer.byteLength(text)
      return text + chunk.toString('utf8', 0, remaining)
    }

    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, timeoutMs)

    child.stdout.on('data', (chunk) => {
      stdout = appendCapped(stdout, chunk)
    })

    child.stderr.on('data', (chunk) => {
      stderr = appendCapped(stderr, chunk)
    })

    child.on('error', (error) => {
      // The process could not even START — a third, distinct failure, invisible
      // if confused with an empty output.
      clearTimeout(timer)
      resolve({ stdout: '', stderr: '', spawnError: error.message, timedOut: false })
    })

    child.on('close', () => {
      clearTimeout(timer)
      resolve({ stdout: stdout.trim(), stderr: stderr.trim(), spawnError: null, timedOut })
    })
  })
}

function parseProbeWindow(windowValue) {
  if (windowValue === null || typeof windowValue !== 'object' || Array.isArray(windowValue) || typeof windowValue.pct !== 'number' || !Number.isFinite(windowValue.pct)) return null
  return {
    pct: windowValue.pct,
    resetLocal: typeof windowValue?.reset_local === 'string' && windowValue.reset_local.length > 0 ? windowValue.reset_local : '?',
    resetsAt: windowValue.resets_at ?? null,
  }
}

// Shared by both the cache-hit and the live-probe path: pull the two known windows out
// of a probe-shaped object (cached or fresh), ignoring anything else it may contain —
// a cache written by a newer/older probe version degrades gracefully to whatever
// windows it still recognizes, never to a crash or a fabricated zero.
function extractWindows(source) {
  const windows = {}
  for (const { key } of WINDOWS) {
    const windowData = parseProbeWindow(source?.[key])
    if (windowData) windows[key] = windowData
  }
  return windows
}

// Each window is watched on its own: a reading is usable when it
// carries at least one window with a numeric percentage (isUsableReading, imported above). A window it
// does not carry is named in words once per run and keeps its history; it is never silently dropped
// (FINDING 2, cross-family review, 2026-07-31). See lib/quota-window-completeness.mjs for the rationale.

function readAccountFingerprint(configDir) {
  try {
    if (typeof configDir !== 'string' || configDir.length === 0) return null
    const claudeJsonPath = configDir === CONFIG_DIR && !SESSION_CONFIG_DIR_SET
      ? join(SESSION_HOME, '.claude.json')
      : join(configDir, '.claude.json')
    const parsed = JSON.parse(readFileSync(claudeJsonPath, 'utf8'))
    const accountUuid = parsed?.oauthAccount?.accountUuid
    if (typeof accountUuid !== 'string' || accountUuid.length === 0) return null
    return createHash('sha256').update(accountUuid).digest('hex').slice(0, 8)
  } catch {
    return null
  }
}

function setBaseline(state, windows, thresholds) {
  for (const { key } of WINDOWS) {
    const windowData = windows[key]
    if (!windowData) continue
    state.lastPct.set(key, windowData.pct)
    state.lastResetsAt.set(key, windowData.resetsAt ?? null)
    const firedForWindow = new Set()
    for (const threshold of thresholds) {
      if (windowData.pct >= threshold) firedForWindow.add(threshold)
    }
    state.fired.set(key, firedForWindow)
  }
}

function clearWindowState(state, windowKey) {
  state.lastPct.delete(windowKey)
  state.lastResetsAt.delete(windowKey)
  state.fired.delete(windowKey)
}

function formatDurationMs(ms) {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000))
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  const parts = []
  if (hours > 0) parts.push(`${hours}h`)
  if (minutes > 0) parts.push(`${minutes}m`)
  if (seconds > 0 || parts.length === 0) parts.push(`${seconds}s`)
  return parts.join(' ')
}

function nextDegradedReminderMs(currentReminderMs) {
  const stepIndex = DEGRADED_REMINDER_STEPS_MS.indexOf(currentReminderMs)
  if (stepIndex >= 0 && stepIndex < DEGRADED_REMINDER_STEPS_MS.length - 1) {
    return DEGRADED_REMINDER_STEPS_MS[stepIndex + 1]
  }
  if (stepIndex === DEGRADED_REMINDER_STEPS_MS.length - 1) {
    return currentReminderMs + HOUR_MS
  }
  return DEGRADED_REMINDER_STEPS_MS[0]
}

function maybeWriteDegradedReminder(state) {
  if (state.degradedElapsedMs < state.nextDegradedReminderMs) return
  flushArmed(); writeLine(`QUOTA WATCH DEGRADED: still blind after ${formatDurationMs(state.degradedElapsedMs)} without a fresh reading`)
  state.nextDegradedReminderMs = nextDegradedReminderMs(state.nextDegradedReminderMs)
}

function noteDegradedSleep(state, sleepMs) {
  state.degradedElapsedMs += sleepMs
}

function resetDegradedVisibility(state) {
  state.degradedElapsedMs = 0
  state.nextDegradedReminderMs = DEGRADED_REMINDER_STEPS_MS[0]
}

function baselineWindow(state, windowKey, pct, thresholds, resetsAt = null) {
  state.lastPct.set(windowKey, pct)
  state.lastResetsAt.set(windowKey, resetsAt)
  const firedForWindow = new Set()
  for (const threshold of thresholds) {
    if (pct >= threshold) firedForWindow.add(threshold)
  }
  state.fired.set(windowKey, firedForWindow)
}

/**
 * A later deadline proves a completed reset only when the previous one is a finite time that has
 * already passed. A deadline corrected or extended before it elapsed proves nothing: that reading
 * goes through the drop classifier, which calls a drop before the deadline "reset unverified".
 */
function deadlineAdvancedPastReset(previousMs, currentMs, nowMs) {
  return Number.isFinite(previousMs) && Number.isFinite(currentMs) && previousMs <= nowMs && currentMs > previousMs
}

// Absorbs binary floating-point error in a subtraction (95 - 92.4 is 2.5999999999999943); values stay unrounded.
const DROP_TOLERANCE_POINTS = 1e-9

/** True when `pct` sits at least the minimum drop below `reference`, at full precision. */
function fellByMinDrop(reference, pct) {
  return reference - pct >= minDrop - DROP_TOLERANCE_POINTS
}

/**
 * An advanced deadline proves a RESET only with account continuity: without an identity signal (the
 * proxy route, or a missing fingerprint) another account looks exactly like a reset, so any drop there
 * goes to the drop classifier. The minimum-drop hysteresis applies only inside the same window.
 */
function windowTransitionKind(previousPct, windowData, previousResetsAt, continuity) {
  const advanced = deadlineAdvancedPastReset(resetsAtToMs(previousResetsAt), resetsAtToMs(windowData.resetsAt), Date.now())
  if (advanced && continuity) return 'reset'
  if (!(windowData.pct < previousPct)) return 'none'
  return advanced || fellByMinDrop(previousPct, windowData.pct) ? 'drop' : 'ignore'
}

/** Re-arm every fired threshold the reading sits a full minimum drop below; the others stay fired. */
function rearmPastHysteresis(fired, pct) {
  for (const threshold of fired ?? []) {
    if (fellByMinDrop(threshold, pct)) fired.delete(threshold)
  }
}

/** Rebaseline a substantial drop without re-arming thresholds still inside their hysteresis band. */
function baselineDroppedWindow(state, key, windowData, thresholds) {
  const previousFired = state.fired.get(key) ?? new Set()
  rearmPastHysteresis(previousFired, windowData.pct)
  baselineWindow(state, key, windowData.pct, thresholds, windowData.resetsAt ?? null)
  for (const threshold of previousFired) state.fired.get(key).add(threshold)
}

function windowDropVerdict(previousPct, previousResetsAt, windowData, continuity, proxy) {
  if (!continuity && !proxy) return { kind: 'drop', detail: `${windowData.pct}% (was ${previousPct}%) — cause undetermined (reset or account change)` }
  if (previousResetsAt === null && !proxy) return { kind: 'reset', detail: `${windowData.pct}% (was ${previousPct}%) — new window, capacity available` }
  return classifyQuotaDrop({ nowMs: Date.now(), previousResetsAt, currentResetsAt: windowData.resetsAt, previousPct, currentPct: windowData.pct, ...(continuity ? { continuity: 'account fingerprint unchanged' } : {}) })
}

/** Handle only this window's reset/drop; the caller still evaluates every other window. */
function noteWindowTransition(state, window, windowData, thresholds, continuity, proxy = false) {
  const previousPct = state.lastPct.get(window.key)
  const previousResetsAt = state.lastResetsAt.get(window.key) ?? null
  const transition = windowTransitionKind(previousPct, windowData, previousResetsAt, continuity)
  // Deadline tracking is not usage hysteresis: every valid deadline is kept, whatever branch follows.
  if (resetsAtToMs(windowData.resetsAt) !== null) state.lastResetsAt.set(window.key, windowData.resetsAt)
  if (transition === 'reset') {
    writeLine(`QUOTA RESET ${window.label}: ${windowData.pct}% (was ${previousPct}%) — reset deadline advanced; new window, thresholds re-armed`)
    state.fired.set(window.key, new Set())
    return false
  }
  if (transition === 'none') return false
  // Retain the recent maximum: bouncing readings must not re-arm a threshold they stay near.
  if (transition === 'ignore') {
    rearmPastHysteresis(state.fired.get(window.key), windowData.pct)
    return true
  }
  const verdict = windowDropVerdict(previousPct, previousResetsAt, windowData, continuity, proxy)
  writeLine(`QUOTA ${verdict.kind === 'reset' ? 'RESET' : 'DROP'} ${window.label}: ${verdict.detail}`)
  baselineDroppedWindow(state, window.key, windowData, thresholds)
  return true
}

/** Partial readings recheck live within the cache tolerance even with an hourly configured poll. */
function readingPollMs() {
  return state.liveMissing ? Math.min(poll * 1000, WATCHER_CACHE_TOLERANCE_MS) : poll * 1000
}

function initialStateLine(windows, thresholds) {
  const parts = []
  for (const { key, label } of WINDOWS) {
    const windowData = windows[key]
    if (!windowData) continue
    const crossed = thresholds.filter((threshold) => windowData.pct >= threshold)
    if (crossed.length === 0) continue
    parts.push(`${label} ${windowData.pct}% (thresholds already crossed: ${crossed.join(',')}%) — reset ${windowData.resetLocal}`)
  }
  if (parts.length === 0) return null
  return `QUOTA STATUS: ${parts.join(' | ')}`
}

// A window the probe does not report is NOT absent: no source can say a plan lacks a window, and the
// host documents omission as also meaning "its reset passed" (see lib/quota-window-completeness.mjs).
// The reader learns in words which windows are watched, once per window and run.
const isAre = (keys) => (keys.length > 1 ? 'are' : 'is')

/** The keys of the windows this reading carries, in WINDOWS order. */
function reportedKeys(windows) {
  return WINDOWS.filter(({ key }) => key in windows).map(({ key }) => key)
}

/** "5h,7d": the labels of the windows this reading carries. */
function watchedLabels(windows) {
  return WINDOWS.filter(({ key }) => key in windows).map(({ label }) => label).join(',')
}

/** A window the probe did not report is said ONCE per run; its crossing and reset history is kept. */
function noteUnreportedWindows(state, windows) {
  const fresh = missingWindows(windows).filter((key) => !state.unreportedSignaled.has(key))
  if (fresh.length === 0) return
  for (const key of fresh) state.unreportedSignaled.add(key)
  writeLine(`QUOTA WATCH: ${windowsInWords(fresh)} ${isAre(fresh)} not reported by the probe — not watched until ${fresh.length > 1 ? 'they are' : 'it is'}; watching ${watchedLabels(windows)} (reported once)`)
}

/** A window with no history (never reported this run, or since an account change) is baselined, never "crossed". */
function noteNewlyReportedWindows(state, windows, thresholds) {
  const fresh = reportedKeys(windows).filter((key) => !state.lastPct.has(key))
  if (fresh.length === 0) return
  const back = Object.fromEntries(fresh.map((key) => [key, windows[key]]))
  setBaseline(state, back, thresholds)
  const status = initialStateLine(back, thresholds)?.replace(/^QUOTA STATUS: /, '')
  writeLine(`QUOTA WATCH: ${windowsInWords(fresh)} ${isAre(fresh)} now reported by the probe — watching ${watchedLabels(windows)}${status ? ` | ${status}` : ''}`)
}

/** After an account change, a window this reading does not carry keeps no history from the old account. */
function forgetUnreportedWindows(state, windows) {
  for (const key of missingWindows(windows)) clearWindowState(state, key)
}

// TEST SEAM — never set outside the test suite; unset in every real deployment.
//
// WHY THIS EXISTS. The integration tests used to race a wall clock (spawn the real
// watcher, sleep N seconds, SIGKILL, count how many probe invocations happened in that
// window) — flagged flaky (2026-07-31): a test that passed alone failed once under the
// contention of the FULL suite running 159 files' worth of child processes concurrently,
// then passed again on a re-run. The window itself was never wrong; the assumption that a
// setTimeout fires within a fixed wall-clock margin under arbitrary system load was.
//
// Rather than widen the windows (a slower flake, same defect), the watcher's own `sleep`
// gets an injectable seam: WT_QUOTA_WATCH_TEST_SLEEP_LOG makes it log the millisecond
// value it was ACTUALLY asked to wait (the real backoff/poll math this file computed) and
// resolve near-instantly instead of waiting it out; WT_QUOTA_WATCH_TEST_MAX_CYCLES bounds
// the run to an exact number of loop iterations before a clean `process.exit(0)`. A test
// then awaits process EXIT (a real signal) instead of a wall-clock delay, and asserts on
// the logged durations directly — deterministic, fast, and no less real: the code path,
// the cache, the backoff math are all the genuine ones, only the WAITING is skipped.
const TEST_SLEEP_LOG = process.env.WT_QUOTA_WATCH_TEST_SLEEP_LOG || null
const TEST_SLEEP_BARRIER = process.env.WT_QUOTA_WATCH_TEST_SLEEP_BARRIER || null
const TEST_MAX_CYCLES = (() => {
  const n = Number(process.env.WT_QUOTA_WATCH_TEST_MAX_CYCLES)
  return Number.isFinite(n) && n > 0 ? n : null
})()
const TEST_SLEEP_BARRIER_MAX_MS = 1_000
const TEST_SEAMS_ACTIVE = new Set([
  ...(TEST_SLEEP_LOG !== null ? ['WT_QUOTA_WATCH_TEST_SLEEP_LOG'] : []),
  ...(TEST_SLEEP_BARRIER !== null ? ['WT_QUOTA_WATCH_TEST_SLEEP_BARRIER'] : []),
  ...(TEST_MAX_CYCLES !== null ? ['WT_QUOTA_WATCH_TEST_MAX_CYCLES'] : []),
])
const TEST_COMPLETE = Symbol('quota-watch-test-complete')
let testCyclesCompleted = 0

// The seam is discipline (an env var nobody but the test suite should set), not a
// mechanism that PREVENTS misuse — env vars leak: inherited by a subprocess, left in a
// shell profile, copied from a CI config. So "never set outside tests" is enforced by
// making it IMPOSSIBLE TO MISS when it fires, not by trusting the discipline. If either
// var is set, this line goes out on the SAME stream `QUOTA WATCH ARMED` uses — the one a
// monitor actually reads — so a leaked seam is loud, not silent. The single most dangerous
// shape this could take unannounced is the quiet one: an exit(0) after a few cycles that
// looks exactly like nothing to report, which is the whole failure family this file exists
// to remove. See the header above this constant block for what the seam does; this is
// what makes it safe to ship with the seam left in.
function testSeamBanner() {
  const controls = [...TEST_SEAMS_ACTIVE].map((name) => `${name}=${process.env[name]}`).join(' ')
  return `⚠ QUOTA WATCH TEST MODE — ${controls} — sleeps may be LOGGED, NOT HONORED, barrier-gated for at most ${TEST_SLEEP_BARRIER_MAX_MS}ms, and/or this run will SELF-EXIT after a fixed number of cycles. This must NEVER be set outside the test suite. If you see this in a real deployment, unset every named control — quota is effectively NOT being watched while this is active.`
}

async function sleep(ms) {
  if (TEST_SLEEP_LOG) {
    try {
      appendFileSync(TEST_SLEEP_LOG, `${ms}\n`)
    } catch {
      /* best effort — a logging failure must not change real watcher behavior */
    }
  }
  if (TEST_MAX_CYCLES !== null) {
    testCyclesCompleted += 1
    if (testCyclesCompleted >= TEST_MAX_CYCLES) {
      // The exact moment the danger described above materializes: about to exit(0),
      // quietly, with a success code. One more loud line right before it, so a leaked
      // seam's LAST output — not just its startup line, in case that scrolled away — says
      // plainly that this was a test exit, not a healthy watcher finding nothing to report.
      writeLine(`${testSeamBanner()} Exiting now (cycle ${testCyclesCompleted}/${TEST_MAX_CYCLES}).`)
      throw TEST_COMPLETE
    }
  }
  if (TEST_SLEEP_BARRIER) {
    const deadline = Date.now() + TEST_SLEEP_BARRIER_MAX_MS
    while (!existsSync(TEST_SLEEP_BARRIER) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10))
    if (!existsSync(TEST_SLEEP_BARRIER)) writeLine(`⚠ QUOTA WATCH TEST BARRIER TIMED OUT after ${TEST_SLEEP_BARRIER_MAX_MS}ms; continuing so this seam cannot stop the real monitor without bound.`)
  }
  await new Promise((resolve) => {
    setTimeout(resolve, TEST_SLEEP_LOG ? 0 : ms)
  })
}

const { poll, timeout, probe, thresholds, minDrop } = parseWatchArgs(process.argv.slice(2))
// This watcher's OWN staleness tolerance — deliberately larger than the per-turn hook's
// TTL. See lib/quota-cache-tolerance.mjs for the full reasoning; the short version: a poll
// interval equal to the hook's TTL made the watcher probe live on almost every cycle.
const WATCHER_CACHE_TOLERANCE_MS = computeWatcherCacheToleranceMs(poll)

if (!existsSync(probe.path)) {
  writeSync(1, `QUOTA WATCH FAILED: selected ${probe.source} not found: ${redact(probe.path)} — quota is NOT being watched\n`)
  process.exit(1)
}

const state = {
  fired: new Map(),
  lastPct: new Map(),
  lastResetsAt: new Map(),
  probeKoSignaled: false,
  probeTimeoutSignaled: false,
  internalErrorSignaled: false,
  fingerprint: null,
  accountKey: null,
  cacheKey: null,
  hasReading: false,
  reported: [],
  lastLiveAt: 0,
  liveAskedAt: 0, // when the latest live reading was asked for: a cache entry older than that is not consumed
  liveMissing: false,
  unreportedSignaled: new Set(),
  consecutiveFailures: 0,
  degradedElapsedMs: 0,
  nextDegradedReminderMs: DEGRADED_REMINDER_STEPS_MS[0],
}

// ── Single-instance guard ────────────────────────────────────────────────────────────────
// Refuse to arm when this PROJECT already has a live watcher.
//
// What a duplicate actually costs is worth stating, because it is not what it looks like:
// two watchers share the on-disk quota cache, so they barely add requests. What they double
// is the NOTIFICATIONS — and a channel that reports the same event twice stops being read,
// which costs exactly the alerts the watcher exists to deliver. The damage is to attention,
// not to the API.
//
// KEYED ON THE WORKING DIRECTORY, not the config dir. The quota belongs to an ACCOUNT, but a
// watcher can only wake the session that armed it — so two different projects on one account
// each legitimately need their own and must not refuse each other. `process.cwd()` is the
// portable proxy for "project": no /proc, no parent-chain walk, no session id (the harness
// exposes none to a spawned monitor).
//
// LIVENESS IS PROVED BY SIGNAL 0, never by an entry's age. A stale entry left by a killed
// process would otherwise lock a project out of ever arming again — a worse failure than the
// duplicate this prevents, and a silent one. That check is also why no cleanup handler is
// registered here: correctness must not depend on a tidy shutdown, and a SIGTERM'd watcher
// cannot run one anyway. Stale entries are pruned on the next arm, by the same read.
//
// CROSS-PLATFORM: `process.kill(pid, 0)`, `process.cwd()` and a JSON file are all portable —
// on Windows signal 0 throws ESRCH for a dead pid exactly as it does on POSIX. No platform
// degrades to a plausible-but-wrong answer here.
const INSTANCES_PATH = join(CONFIG_DIR, '.quota-watch-instances.json')

function readWatchInstances() {
  try {
    const parsed = JSON.parse(readFileSync(INSTANCES_PATH, 'utf8'))
    return Array.isArray(parsed) ? parsed : []
  } catch {
    // Absent, unreadable or corrupt — treat as empty. A guard that dies on its own
    // bookkeeping file would take the watcher down with it, turning a cosmetic problem
    // into the blind watcher this whole file exists to avoid.
    return []
  }
}

function isPidAlive(pid) {
  return retainProcessOwner(pid)
}

const watchCwd = process.cwd()
const liveInstances = readWatchInstances().filter((e) => e?.pid !== process.pid && isPidAlive(e?.pid))
const sameProjectWatcher = liveInstances.find((e) => e?.cwd === watchCwd)

if (sameProjectWatcher && process.env.WT_QUOTA_WATCH_ALLOW_DUPLICATE !== '1') {
  writeLine(
    `QUOTA WATCH NOT ARMED: this project already has a live watcher (pid ${sameProjectWatcher.pid}` +
      `${sameProjectWatcher.startedAt ? `, armed ${sameProjectWatcher.startedAt}` : ''}). ` +
      'A second one would double every notification without watching anything more. ' +
      'Quota IS being watched — by that one. Set WT_QUOTA_WATCH_ALLOW_DUPLICATE=1 to arm anyway.',
  )
  // Exit 0, not 1: nothing failed. The watcher a monitor asked for already exists, and a
  // non-zero code here would read as "quota is not being watched", which is the opposite
  // of what just happened.
  process.exit(0)
}

try {
  writeFileSync(
    INSTANCES_PATH,
    `${JSON.stringify([...liveInstances, { pid: process.pid, cwd: watchCwd, startedAt: new Date().toISOString() }], null, 2)}\n`,
  )
} catch {
  // Registering is best-effort: failing to record this instance makes a future duplicate
  // possible, which is a nuisance. Refusing to WATCH over it would be a real failure.
}

// The arming confirmation is HELD, not written yet, so it can be merged into the first reading.
// Two notifications a second apart, saying "I armed" then "here is the state", read as a
// DUPLICATE to whoever is watching the channel — and a channel that looks like it repeats itself
// stops being read, which costs the alerts this watcher exists to deliver. One line carries both
// facts with no loss.
//
// Holding it is safe because silence is impossible: every probe-failure path calls `flushArmed()`
// immediately before its own `QUOTA WATCH DEGRADED:` line, so a watcher whose probe never yields a
// reading still announces that it armed AND which probe it selected — the operator needs the
// second fact most precisely when the first one is going wrong.
//
// ⚠ An earlier version deferred the flush to the SECOND poll cycle instead. That looked
// equivalent and was not: a watcher stopped inside its first cycle — which is the shape of every
// bounded test run, and of a short-lived diagnostic run — never announced itself at all. The
// guarantee has to be "before any other output", never "eventually".
let ARMED_LINE = `QUOTA WATCH ARMED: thresholds=${thresholds.join(',')} poll=${poll}s probe=${basename(probe.path)} source=${probe.source}`
let armedPending = true

/** Emit the held arming line on its own — used by every path that is NOT the first reading. */
function flushArmed() {
  if (!armedPending) return
  armedPending = false
  writeLine(ARMED_LINE)
}
if (TEST_SEAMS_ACTIVE.size > 0) writeLine(testSeamBanner())

while (true) {
  // If a whole cycle passed without producing a reading, the held arming line has waited long
  // enough — put it out on its own. Merging exists to remove a same-second duplicate, never to
  // delay the confirmation that the watcher started: a reader left in silence would reasonably
  // conclude nothing armed at all, which is the exact state this file exists to make impossible.
  try {
    if (ROUTE.route === 'unknown') {
      ARMED_LINE = `QUOTA WATCH ARMED: thresholds=${thresholds.join(',')} poll=${poll}s probe=none source=none route=unknown family=unknown`
      flushArmed()
      writeLine(`QUOTA WATCH DEGRADED: route ${ROUTE.base} has no quota source (${ROUTE.reason}) — quota is NOT being watched`)
      while (true) await sleep(poll * 1000)
    }

    if (ROUTE.route === 'proxy') {
      ARMED_LINE = `QUOTA WATCH ARMED: thresholds=${thresholds.join(',')} poll=${poll}s probe=cli-proxy source=cli-proxy route=proxy ${ROUTE.base} family=unknown`
      const sessionId = process.env.CLAUDE_CODE_SESSION_ID || ''
      const slug = process.cwd().replace(/[^A-Za-z0-9-]/g, '-')
      const transcriptPath = join(CONFIG_DIR, 'projects', slug, `${sessionId}.jsonl`)
      let transcriptTail = ''
      try { transcriptTail = readTranscriptTail(transcriptPath, 64 * 1024) } catch { /* env defaults remain a valid source */ }
      const usage = await fetchProxyUsage({ base: ROUTE.base, token: ROUTE.token, sessionId, model: effectiveModel({ transcriptTail }), timeoutMs: 8000 })
      if (!usage.ok) {
        state.consecutiveFailures += 1
        if (!state.probeKoSignaled) {
          state.probeKoSignaled = true
          flushArmed(); writeLine(`QUOTA WATCH DEGRADED: ${usage.reason} (reported once)`)
        }
        const backoffMs = computeBackoffMs(poll, state.consecutiveFailures)
        await sleep(backoffMs)
        continue
      }

      const reading = normalizeProxyUsage(usage)
      ARMED_LINE = `QUOTA WATCH ARMED: thresholds=${thresholds.join(',')} poll=${poll}s probe=cli-proxy source=cli-proxy route=proxy ${ROUTE.base} family=${reading.family}`
      state.probeKoSignaled = false
      state.consecutiveFailures = 0
      if (!state.hasReading) {
        for (const windowData of reading.windows) baselineWindow(state, windowData.key, windowData.pct, thresholds, windowData.resetsAt ?? null)
        state.hasReading = true
        flushArmed()
        await sleep(poll * 1000)
        continue
      }
      for (const windowData of reading.windows) {
        if (noteWindowTransition(state, { key: windowData.key, label: `${reading.family} ${windowData.label}` }, windowData, thresholds, false, true)) continue
        let fired = state.fired.get(windowData.key)
        if (!fired) { fired = new Set(); state.fired.set(windowData.key, fired) }
        for (const threshold of thresholds) {
          if (windowData.pct >= threshold && !fired.has(threshold)) {
            fired.add(threshold)
            writeLine(`QUOTA ${reading.family} ${windowData.label}: ${windowData.pct}% — crossed the ${threshold}% threshold${windowData.resetLocal ? `, resets ${windowData.resetLocal}` : ' (no reset time reported)'}`)
          }
        }
        state.lastPct.set(windowData.key, windowData.pct)
        state.lastResetsAt.set(windowData.key, windowData.resetsAt ?? null)
      }
      await sleep(poll * 1000)
      continue
    }

    let windows = {}
    let sourceData = null
    let viaCache = false
    let readingFingerprint = null
    let askedAt = 0

    // Cache-first: a reading already on disk (ours from a previous poll, another
    // watcher's, or the per-turn hook's) is used as-is when it is fresh enough BY THIS
    // WATCHER'S OWN TOLERANCE (WATCHER_CACHE_TOLERANCE_MS — deliberately looser than the
    // hook's own TTL, see lib/quota-cache-tolerance.mjs) — no network call at all. This is
    // what stops N independent watchers/sessions from each hitting the live endpoint on
    // their own schedule.
    //
    // FINDING 1 fix (cross-family review, 2026-07-31): the cache is NEVER consulted for
    // the very first reading (`!state.hasReading`) — the BASELINE always comes from a live
    // probe. That file lives at a fixed, predictable path any process on the machine can
    // write; "structurally valid JSON with the right shape" is not "authentic", and there
    // is no cheap way to authenticate it without breaking the hook's format (which stays
    // unsigned, unauthenticated by design). The danger is specific to the baseline: it
    // seeds `state.fired`, so a poisoned reading with pct=95 for every window would mark
    // every threshold as "already crossed" and PERMANENTLY suppress every real crossing at
    // that level for the rest of this process's life — a silent guard inversion, exactly
    // the failure class this whole change exists to remove. A poisoned reading consulted
    // only in STEADY STATE (after a genuine baseline) is lower-risk by comparison: it can
    // at worst produce one wrong-but-VISIBLE threshold line, self-correcting on the next
    // real reading — annoying, not silent. So only the baseline is hardened; steady-state
    // cache trust is unchanged. Argued explicitly, not left implicit: disabling the cache
    // entirely would defeat SUIVI 1/2 (the whole point of this change); requiring a live
    // probe for EVERY reading was rejected for the same reason.
    const cachedReading = await readAccountCache(state)
    // An entry older than the latest live reading (one from before a window reset, say) would undo that reading.
    if (cachedReading && cachedReading.fresh && cachedReading.at >= state.liveAskedAt) {
      const cachedWindows = extractWindows(cachedReading.data)
      // A cached reading must carry every window any live reading of this account carried, so a
      // partial cache written by another process never blinds a window the live probe still reports.
      if (isUsableReading(cachedWindows, state.reported)) {
        windows = cachedWindows
        sourceData = cachedReading.data
        viaCache = true
        readingFingerprint = cachedReading.fingerprint
      }
      // A fresh-but-unusable (partial or foreign-shaped) cache is NOT trusted as a
      // reading — falls through to a live probe just like a cold cache would.
    }

    if (!viaCache) {
      // Read BEFORE the probe: a login switch while the request runs must not stamp A's reading as B's.
      const fingerprintBeforeProbe = readAccountFingerprint(CONFIG_DIR)
      askedAt = Date.now()
      const { stdout: rawJson, stderr: probeStderr, spawnError, timedOut } = await runProbe(probe.path, timeout * 1000)

      if (timedOut) {
        state.consecutiveFailures += 1
        if (!state.probeTimeoutSignaled) {
          state.probeTimeoutSignaled = true
          flushArmed(); writeLine(`QUOTA WATCH DEGRADED: probe exceeded its ${timeout}s timeout and was stopped (reported once)`)
        }
        maybeWriteDegradedReminder(state)
        const backoffMs = computeBackoffMs(poll, state.consecutiveFailures)
        await sleep(backoffMs)
        noteDegradedSleep(state, backoffMs)
        continue
      }

      if (spawnError) {
        state.consecutiveFailures += 1
        if (!state.probeKoSignaled) {
          state.probeKoSignaled = true
          flushArmed(); writeLine(`QUOTA WATCH DEGRADED: probe could not START: ${spawnError} (reported once)`)
        }
        maybeWriteDegradedReminder(state)
        const backoffMs = computeBackoffMs(poll, state.consecutiveFailures)
        await sleep(backoffMs)
        noteDegradedSleep(state, backoffMs)
        continue
      }

      if (rawJson.length === 0) {
        state.consecutiveFailures += 1
        if (!state.probeKoSignaled) {
          state.probeKoSignaled = true
          const reason = probeStderr.length > 0 ? redact(probeStderr.split('\n')[0]).slice(0, 200) : 'no reason given'
          flushArmed(); writeLine(`QUOTA WATCH DEGRADED: probe returned nothing (${reason}) (reported once)`)
        }
        maybeWriteDegradedReminder(state)
        const backoffMs = computeBackoffMs(poll, state.consecutiveFailures)
        await sleep(backoffMs)
        noteDegradedSleep(state, backoffMs)
        continue
      }

      let parsed
      try {
        parsed = JSON.parse(rawJson)
      } catch {
        state.consecutiveFailures += 1
        if (!state.probeKoSignaled) {
          state.probeKoSignaled = true
          flushArmed(); writeLine('QUOTA WATCH DEGRADED: probe output UNPARSEABLE (invalid JSON) (reported once)')
        }
        maybeWriteDegradedReminder(state)
        const backoffMs = computeBackoffMs(poll, state.consecutiveFailures)
        await sleep(backoffMs)
        noteDegradedSleep(state, backoffMs)
        continue
      }

      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        state.consecutiveFailures += 1
        if (!state.probeKoSignaled) {
          state.probeKoSignaled = true
          flushArmed(); writeLine('QUOTA WATCH DEGRADED: probe output INVALID (expected a JSON object with a usable window) (reported once)')
        }
        maybeWriteDegradedReminder(state)
        const backoffMs = computeBackoffMs(poll, state.consecutiveFailures)
        await sleep(backoffMs)
        noteDegradedSleep(state, backoffMs)
        continue
      }

      const liveWindows = extractWindows(parsed)

      // Honor a custom probe's explicit no-subscription declaration before validating windows.
      // The bundled endpoint has no known discriminator and emits 'unknown' for empty data;
      // missing percentages alone can never justify stopping.
      if (parsed?.quota_model === 'none') {
        writeLine(
          'QUOTA WATCH STOPPING: this account has no subscription quota (usage-billed), so there ' +
            'is no five-hour or seven-day window to watch. Nothing is wrong — there is simply ' +
            'nothing to report, and a watcher that kept polling would look armed while watching ' +
            'nothing.',
        )
        process.exit(0)
      }

      // A reading with NO numeric window is a failed probe: DEGRADED, with backoff. A reading with
      // at least one is usable; the windows it lacks are named below, once, and keep their history.
      if (!isUsableReading(liveWindows)) {
        state.consecutiveFailures += 1
        if (!state.probeKoSignaled) {
          state.probeKoSignaled = true
          flushArmed(); writeLine(`QUOTA WATCH DEGRADED: probe output INVALID (missing window(s): ${missingWindows(liveWindows).join(',')}) (reported once)`)
        }
        maybeWriteDegradedReminder(state)
        const backoffMs = computeBackoffMs(poll, state.consecutiveFailures)
        await sleep(backoffMs)
        noteDegradedSleep(state, backoffMs)
        continue
      }

      // The login identity changed while the probe ran (or became readable/unreadable): the reading
      // belongs to no known account. It is neither cached nor baselined; the next poll probes again.
      // The race INSIDE the probe (its credentials read vs its request) is not visible from here.
      if (readAccountFingerprint(CONFIG_DIR) !== fingerprintBeforeProbe) {
        flushArmed(); writeLine('QUOTA WATCH: the login account changed while the probe ran — reading discarded, probing again next poll')
        await sleep(readingPollMs())
        continue
      }

      // Live probe succeeded: refill the shared cache so the per-turn hook and any other
      // watcher can use this reading instead of hitting the endpoint again inside the TTL
      // window. Best-effort — a cache write failure must never take the watcher down.
      await refillLoginCache(parsed, fingerprintBeforeProbe)

      windows = liveWindows
      sourceData = parsed
      readingFingerprint = liveReadingFingerprint(parsed, fingerprintBeforeProbe)
    }

    // Probe-health state describes the PROBE, so ONLY a successful LIVE probe clears it.
    // Clearing it on a cache-sourced reading was wrong in two compounding ways, both
    // observed 2026-07-31 with several sessions running against one account:
    //   1. the shared cache alternates fresh/stale as any session takes a turn, so every
    //      stale-cache cycle re-armed the "reported once" notice — the DEGRADED line then
    //      repeats for the whole session instead of once;
    //   2. worse, it reset consecutiveFailures, so the exponential backoff could never
    //      grow past one — the watcher kept probing at full cadence precisely while the
    //      endpoint was rate-limiting it, sustaining the 429 it was backing off from.
    // A cache hit says nothing about whether the endpoint recovered; only a live probe does.
    if (!viaCache) {
      const recovered = state.probeKoSignaled || state.probeTimeoutSignaled
      state.probeKoSignaled = false
      state.probeTimeoutSignaled = false
      state.consecutiveFailures = 0
      resetDegradedVisibility(state)
      state.lastLiveAt = Date.now()
      state.liveAskedAt = askedAt
      state.liveMissing = missingWindows(windows).length > 0
      if (recovered && state.hasReading) writeLine(`${ARMED_LINE} | watching ${watchedLabels(windows)}`)
    }

    if (!state.hasReading) {
      const status = initialStateLine(windows, thresholds)?.replace(/^QUOTA STATUS: /, '')
      setBaseline(state, windows, thresholds)
      state.reported = reportedKeys(windows)
      state.fingerprint = readingFingerprint
      state.accountKey = probeAccountKey(sourceData)
      state.cacheKey = readingCacheKey(sourceData)
      state.hasReading = true
      // ONE line, not two: the arming confirmation and the first reading are the same event from
      // the reader's side. `line` can legitimately be empty (nothing worth reporting yet), in
      // which case the arming line still goes out alone — the reader must always learn it armed.
      // The arming line names the windows watched; a window not reported follows on its own line.
      if (armedPending) {
        armedPending = false
        writeLine([ARMED_LINE, `watching ${watchedLabels(windows)}`, status].filter(Boolean).join(' | '))
      } else {
        writeLine(`${ARMED_LINE} | watching ${watchedLabels(windows)}`)
        if (status) writeLine(`QUOTA STATUS: ${status}`)
      }
      noteUnreportedWindows(state, windows)
      await sleep(readingPollMs())
      continue
    }

    noteUnreportedWindows(state, windows)

    const currentFingerprint = readingFingerprint
    const previousFingerprint = state.fingerprint
    if (accountChanged(state, sourceData, currentFingerprint)) {
      // Four hex chars kept: signals the change while limiting residual correlation.
      writeLine(`QUOTA ACCOUNT CHANGED: ${previousFingerprint?.slice(0, 4) ?? '?'} -> ${currentFingerprint?.slice(0, 4) ?? '?'}`)
      forgetUnreportedWindows(state, windows)
      setBaseline(state, windows, thresholds)
      state.reported = reportedKeys(windows)
      state.fingerprint = currentFingerprint
      await sleep(readingPollMs())
      continue
    }

    noteNewlyReportedWindows(state, windows, thresholds)
    if (!viaCache) state.reported = [...new Set([...state.reported, ...reportedKeys(windows)])]

    for (const { key, label } of WINDOWS) {
      const windowData = windows[key]
      if (!windowData) {
        // A window this reading does not carry keeps its crossing and reset history: an unusable
        // reading must never re-arm thresholds already crossed or forget a reset time. Never fabricated.
        continue
      }
      if (noteWindowTransition(state, { key, label }, windowData, thresholds, previousFingerprint !== null && currentFingerprint !== null)) continue

      let firedForWindow = state.fired.get(key)
      if (!firedForWindow) {
        firedForWindow = new Set()
        state.fired.set(key, firedForWindow)
      }

      for (const threshold of thresholds) {
        if (windowData.pct >= threshold && !firedForWindow.has(threshold)) {
          firedForWindow.add(threshold)
          writeLine(`QUOTA ${label}: ${windowData.pct}% — crossed the ${threshold}% threshold${windowData.resetLocal ? `, resets ${windowData.resetLocal}` : ' (no reset time reported)'}`)
        }
      }

      state.lastPct.set(key, windowData.pct)
      state.lastResetsAt.set(key, windowData.resetsAt)
    }

    state.fingerprint = currentFingerprint
    await sleep(readingPollMs())
  } catch (error) {
    if (error === TEST_COMPLETE) break
    // ⚠ Without this net, a single unexpected probe output (`null`, a missing
    // field) kills the process. A DEAD watcher is indistinguishable from one
    // that has nothing to report — exactly the failure this whole file exists
    // to remove. Say so and continue.
    // ⚠ Once only: repeating every cycle would flood the channel and get the
    // monitor auto-stopped, manufacturing the very silence this net exists to avoid.
    if (!state.internalErrorSignaled) {
      state.internalErrorSignaled = true
      flushArmed(); writeLine(`QUOTA WATCH DEGRADED: internal watcher error, cycles skipped: ${redact(error?.message ?? error)} (reported once)`)
    }
    maybeWriteDegradedReminder(state)
    const pollMs = poll * 1000
    await sleep(pollMs)
    noteDegradedSleep(state, pollMs)
  }
}
