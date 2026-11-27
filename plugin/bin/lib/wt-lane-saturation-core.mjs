import { stripNonCommandText } from './command-invocation.mjs'
import { inspectLaneLockWait, pgrepLaneName } from './host/lane-lock-wait.mjs'
import { inspectLaneQueueWait } from './host/lane-queue-wait.mjs'

/** Shared default for hook and wt-lane admission. The hook's explicit environment override
 *  changes its advisory/deny bound; wt-lane retains this hard launch ceiling. */
export const DEFAULT_MAX = 16
/** Process names that ARE a lane call. Matched by exact process name (see below). */
export const LANE_PROCESS_NAMES = ['opencode', 'codex']
/** Substrings that mean the command is trying to USE the lane, as opposed to merely
 *  mentioning it (a grep, a doc edit, this file). Narrow on purpose: a guard that fires on
 *  every command containing the word becomes noise within a day. */
export const LANE_INVOCATIONS = [/\bopencode\s+run\b/, /\bcodex\s+exec\b/, /\bnode\s+\S*wt-lane\.mjs\b/]

/** Strip heredoc/quoted-string bodies and shell comments before testing LANE_INVOCATIONS — a
 *  command line MIXES code and data, and a textual guard that reads a heredoc or a quoted
 *  string as if the shell would execute it refuses correct work (this project's own
 *  documented gotcha). Without this, `echo 'opencode run x'`, `printf '%s' 'opencode run'`,
 *  or a `# opencode run` comment all read as a real invocation — harmless while this guard
 *  only warned, but a genuine false-deny now that it can refuse the call outright, for ANY
 *  Bash caller including the main session.
 *
 *  Deliberately simple, not a shell parser: strips '...'/"..." bodies (escaped quotes inside
 *  double quotes respected); `command-invocation.mjs` owns heredoc and quote stripping; this
 *  function only adds comment stripping. This
 *  narrows false positives (mention-only text) at essentially no cost to true positives: a
 *  real invocation is never itself wrapped in quotes or written after a comment marker. */
export function stripNonExecutedText(command) {
  command = stripNonCommandText(command)
  let out = ''
  let i = 0
  while (i < command.length) {
    const ch = command[i]
    if (ch === '#') break // unquoted '#' starts a comment: nothing after it executes
    out += ch
    i += 1
  }
  return out
}

/** The default wait inspector: a lane queued on the suite lock (proved from its supervision record,
 *  its process shape and the host queue), else a lane blocked in a synchronous lock client. Only a
 *  `waiting` verdict discounts a lane; every other answer leaves it counted. */
export function inspectLaneWait(pid) {
  const queued = inspectLaneQueueWait(pid)
  if (queued?.state === 'waiting') return queued
  const chained = inspectLaneLockWait(pid)
  if (chained?.state === 'waiting') return chained
  return { state: 'unknown', reason: `${queued?.reason ?? 'no queue-wait verdict'}; ${chained?.reason ?? 'no lock-wait verdict'}` }
}

function counterOptions(options) {
  return { pgrep: options?.pgrep ?? pgrepLaneName, inspectLockWait: options?.inspectLockWait ?? inspectLaneWait }
}

function failedPgrepStatus(res) {
  return res.status !== 0 && res.status !== 1
}

function pgrepFailure(res, name) {
  if (res.error?.code === 'ETIMEDOUT') return `pgrep did not answer in time for "${name}" and was stopped`
  if (res.error) return `pgrep is unavailable (${res.error.message})`
  // pgrep exits 1 when nothing matched — that is a real zero, not an error.
  if (failedPgrepStatus(res)) return `pgrep exited ${res.status} for "${name}"`
  return null
}

/** Count lane processes by EXACT PROCESS NAME, discounting only positively proved lock waits.
 *
 *  ⚠ THE OBVIOUS FORM IS WRONG AND INFLATES BY CONSTRUCTION. `pgrep -f 'opencode run'`
 *  matches any process whose COMMAND LINE contains that string — which includes the shell
 *  that is about to run it, this checker's own invocation if it were passed as an
 *  argument, and every unrelated shell carrying the text. Measured on this machine with
 *  ZERO lane calls running: `pgrep -c -f 'opencode run'` returned 2, `pgrep -c -x
 *  opencode` returned 0. A positive control (a real process named opencode) then moved the
 *  -x count 0 → 1 → 0 while the -f count stayed pinned at its own noise.
 *
 *  So: `-x`, which matches the kernel's process name and cannot match a shell that merely
 *  mentions it.
 *
 *  An ok result includes the raw `liveCount`, retained `count`/`pids`, and `excludedCount` plus
 *  a reason per excluded PID. Unknown idle evidence retains the PID; failed pgrep remains unknown.
 *  Returns `{ state: 'ok', count }` or `{ state: 'unknown', reason }` — NEVER a zero it
 *  could not measure. "pgrep is missing" and "nothing is running" are opposite facts, and
 *  reporting the first as the second would tell a caller the lane is free at exactly the
 *  moment nobody can tell. */
export function countLaneProcessesReal(names = LANE_PROCESS_NAMES, ownedPids = null, options) {
  const { pgrep, inspectLockWait } = counterOptions(options)
  // A Set: one process returned by two name queries (it changed name between them) counts once.
  const matchedPids = new Set()
  const owned = ownedPids === null ? null : new Set(ownedPids)
  for (const name of names) {
    const res = pgrep(name)
    const failure = pgrepFailure(res, name)
    if (failure) return { state: 'unknown', reason: failure }
    const lines = String(res.stdout ?? '').trim().split(/\s+/).filter(Boolean)
    if (lines.some((line) => !/^\d+$/.test(line) || !Number.isSafeInteger(Number(line)) || Number(line) < 1)) {
      // Never turn malformed output into a false zero. The caller reports measurement as
      // unknown and deliberately allows with a warning: a broken counter is not evidence
      // on which a deny-capable hook may safely block every lane call.
      return { state: 'unknown', reason: `pgrep returned a malformed pid for "${name}"` }
    }
    const pids = lines.map(Number)
    const selected = owned === null ? pids : pids.filter((pid) => owned.has(pid))
    for (const pid of selected) matchedPids.add(pid)
  }
  return countNonWaitingLanes([...matchedPids], inspectLockWait)
}

function isProvedWait(evidence) {
  return evidence?.state === 'waiting' && typeof evidence.reason === 'string' && evidence.reason.trim() !== ''
}

// One waiter key stands for one queued request: a second pid carrying the same key is a lane that
// was not proved to be that request, so it stays counted.
function claimWaiterKey(evidence, claimed) {
  const key = typeof evidence.waiterKey === 'string' && evidence.waiterKey !== '' ? evidence.waiterKey : null
  if (key === null) return true
  if (claimed.has(key)) return false
  claimed.add(key)
  return true
}

function countNonWaitingLanes(matchedPids, inspectLockWait) {
  const pids = []
  const excluded = []
  const claimed = new Set()
  for (const pid of matchedPids) {
    let evidence
    try { evidence = inspectLockWait(pid) } catch { /* a broken idle detector must retain the lane */ }
    if (isProvedWait(evidence) && claimWaiterKey(evidence, claimed)) excluded.push({ pid, reason: evidence.reason })
    else pids.push(pid)
  }
  return { state: 'ok', count: pids.length, pids, liveCount: matchedPids.length, excludedCount: excluded.length, excluded }
}

export function laneSaturationTestSeams(env = process.env) {
  const active = new Set()
  if (env['WT_LANE_SATURATION_TEST_MODE'] === '1') {
    active.add('WT_LANE_SATURATION_TEST_MODE')
    if (env['WT_LANE_SATURATION_TEST_PIDS'] !== undefined) active.add('WT_LANE_SATURATION_TEST_PIDS')
  }
  return active
}

export function laneSaturationTestBanner(env = process.env) {
  const active = laneSaturationTestSeams(env)
  if (active.size === 0) return null
  const controls = [...active].map((name) => `${name}=${env[name]}`).join(' ')
  return `⚠ LANE SATURATION TEST MODE — ${controls} — only a non-empty, parseable owned PID list may narrow counting; empty or malformed input leaves the real count in force. This must NEVER be set outside the test suite.`
}

function testOwnedPids(env) {
  if (env['WT_LANE_SATURATION_TEST_MODE'] !== '1') return null
  const raw = String(env['WT_LANE_SATURATION_TEST_PIDS'] ?? '').trim()
  if (!raw) return null
  const parts = raw.split(',').map((part) => part.trim())
  if (parts.some((part) => !/^\d+$/.test(part) || !Number.isSafeInteger(Number(part)) || Number(part) < 1)) return null
  return [...new Set(parts.map(Number))]
}

export function boundFromEnvReal(env = process.env) {
  const raw = env['WT_LANE_MAX_CONCURRENT']
  if (raw === undefined || raw.trim() === '') return { bound: DEFAULT_MAX, source: 'default' }
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isFinite(parsed) || parsed < 1) return { bound: DEFAULT_MAX, source: 'default (env value unusable)' }
  return { bound: parsed, source: 'WT_LANE_MAX_CONCURRENT' }
}

/** Enforcement mode is a NAMED, independent parameter from the bound itself — a rollback
 *  lever for the ACT of blocking, separate from the lever that sizes the bound. `deny` is
 *  the default: an advisory a caller can read and ignore does not meet the card's own
 *  closing criterion ("a second launcher genuinely bounds itself or waits"), which a
 *  README-only warning was measured, on this exact card, to fail — a caller who saw the
 *  message chose to proceed anyway, because nothing forced otherwise. `warn` reverts to
 *  print-only behavior instantly, without a code change, if this guard's false-positive
 *  rate under real usage turns out to be a problem: a guard that blocks correct work gets
 *  switched off and takes its real case with it, so the switch itself must be immediate. */
export function enforceModeFromEnvReal(env = process.env) {
  const raw = String(env['WT_LANE_ENFORCE_MODE'] ?? '').trim().toLowerCase()
  return raw === 'warn' ? 'warn' : 'deny'
}

function laneCountSummary(live) {
  return `${live.count} call(s) counted, ${live.excludedCount ?? 0} excluded as lock waiters`
}

function isLaneCommand(command) {
  return typeof command === 'string' && LANE_INVOCATIONS.some((re) => re.test(stripNonExecutedText(command)))
}

export function evaluateLaneCall(
  payload,
  {
    countLaneProcesses = null,
    boundFromEnv = boundFromEnvReal,
    enforceModeFromEnv = enforceModeFromEnvReal,
    env = process.env,
  } = {},
) {
  const command = payload?.tool_input?.command
  if (!isLaneCommand(command)) {
    return { silent: true }
  }

  const { bound, source } = boundFromEnv(env)
  const live = countLaneProcesses
    ? countLaneProcesses()
    : countLaneProcessesReal(LANE_PROCESS_NAMES, testOwnedPids(env))

  return laneCountVerdict(live, bound, source, enforceModeFromEnv, env)
}

function unknownLaneVerdict(live) {
  return {
    silent: false,
    deny: false,
    message:
      `[wt] lane usage NOT MEASURED before this call — ${live.reason}. ` +
      `This is not a report that the lane is free; it is a report that nothing was counted. ` +
      `If a batch dies on timeout shortly after, contention is the first hypothesis, not the last.`,
  }
}

function laneCountVerdict(live, bound, source, enforceModeFromEnv, env) {
  if (live.state === 'unknown') {
    // NEVER deny on a measurement failure: "pgrep is missing" and "nothing is running" are
    // opposite facts, and the one clean thing a broken measurement can do is stay out of
    // the caller's way rather than block on a guess.
    return unknownLaneVerdict(live)
  }

  // The count EXCLUDES the call about to be made — it has not started yet.
  if (live.count + 1 <= bound) return { silent: true }

  const mode = enforceModeFromEnv(env)
  const deny = mode === 'deny'

  return laneBoundVerdict(live, bound, source, deny)
}

function laneBoundVerdict(live, bound, source, deny) {
  return {
    silent: false,
    deny,
    message: [
      `[wt] ${deny ? 'Refused: ' : ''}the external lane is at or past its bound: ${laneCountSummary(live)}; ` +
        `this one would make ${live.count + 1}, bound ${bound} (${source}).`,
      `  What happens past the bound is NOT a clean refusal from the CLI itself: the lane ` +
        `rate-limits and retries, latency goes up roughly 5-8x, and then YOUR OWN timeout ` +
        `converts that slowdown into a dead call. Four batches were lost that way in the ` +
        `incident this guard comes from.`,
      `  ⚠ A 0-byte output file while the process is alive does NOT distinguish "queued" from ` +
        `"about to expire" — both look identical until the last second, so do not read silence ` +
        `as progress.`,
      deny
        ? `  This call is REFUSED, not merely flagged: an informed caller was measured choosing ` +
          `to proceed anyway on the advisory form, which is why this now blocks. Later readers ` +
          `cannot tell "queued" from "about to expire" from the output alone, so the refusal ` +
          `itself is the only reliable signal. Fix: wait for a live call to drain and retry, or ` +
          `raise the bound deliberately via WT_LANE_MAX_CONCURRENT if the subscribed plan ` +
          `supports it. To fall back to advisory-only, set WT_LANE_ENFORCE_MODE=warn.`
        : `  Options: wait for the live calls to drain, size this call's timeout for latency UNDER ` +
          `LOAD rather than in isolation, or raise the bound deliberately via WT_LANE_MAX_CONCURRENT ` +
          `if the subscribed plan supports it.\n  This is advisory (WT_LANE_ENFORCE_MODE=warn) — the ` +
          `call is NOT blocked.`,
    ].join('\n'),
  }
}
