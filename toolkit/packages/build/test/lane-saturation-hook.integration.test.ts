// Integration: these cases drive real processes (a copied shell named opencode, the real pgrep, the real hook CLI over stdin) because counting and refusing real lane processes is what they prove.

import { spawn, spawnSync, type ChildProcess } from '../../../test-support/bounded-hook-spawn.mjs'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
// @ts-expect-error runtime .mjs helper under plugin/bin/lib/
import { LANE_PROCESS_NAMES, countLaneProcessesReal } from '../../../../plugin/bin/lib/wt-lane-saturation-core.mjs'
// @ts-expect-error runtime .mjs host boundary
import { inspectLaneLockWait } from '../../../../plugin/bin/lib/host/lane-lock-wait.mjs'
// @ts-expect-error runtime .mjs host boundary
import { currentPidNamespace, processStartTime } from '../../../../plugin/bin/lib/host/pid-namespace.mjs'
import { prepareFakeLane } from './helpers/owned-lane-process.js'

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const HOOK = join(REPO_ROOT, 'plugin/bin/wt-lane-saturation-hook.mjs')

const roots: string[] = []
const ORIGINAL_ENFORCE_MODE = process.env.WT_LANE_ENFORCE_MODE

function childExit(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise<void>((resolve) => child.once('exit', () => resolve()))
}

async function waitForOwnedLane(pid: number, executable: string, patienceMs = 10_000) {
  const deadline = Date.now() + patienceMs
  while (Date.now() < deadline) {
    const count = countLaneProcessesReal(['opencode'], [pid])
    let argvMatches = true
    if (process.platform === 'linux') {
      try { argvMatches = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')[0] === executable } catch { argvMatches = false }
    }
    if (count.state === 'ok' && count.pids?.includes(pid) && argvMatches) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`owned lane pid ${pid} did not become visible with argv ${executable}`)
}

async function stopOwnedChild(child: ChildProcess, executable: string) {
  if (!child.pid) return
  await waitForOwnedLane(child.pid, executable)
  const exited = childExit(child)
  child.kill('SIGTERM')
  await exited
}

function verifyOwnedArgv(child: ChildProcess, executable: string) {
  if (!child.pid) throw new Error('owned child has no pid')
  if (process.platform === 'linux') {
    expect(readFileSync(`/proc/${child.pid}/cmdline`, 'utf8').split('\0')[0]).toBe(executable)
  } else {
    expect(child.spawnfile).toBe(executable)
  }
}
// Every fake lane this file starts, killed after each test whether or not the counter under test
// ever saw it, so a broken limiter cannot leave a process behind for the next test to count.
const ownedChildren: ChildProcess[] = []
function trackOwned<T extends ChildProcess>(child: T): T {
  ownedChildren.push(child)
  return child
}
afterEach(() => {
  for (const child of ownedChildren.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
  // A test asserting the real default must delete the env var to observe it — restore
  // whatever was there before (present or absent) so later tests, or a CI/operator-set
  // value, are never silently discarded by this file.
  if (ORIGINAL_ENFORCE_MODE === undefined) delete process.env.WT_LANE_ENFORCE_MODE
  else process.env.WT_LANE_ENFORCE_MODE = ORIGINAL_ENFORCE_MODE
})

async function awaitWaitVerdict(pid: number, state: string) {
  const deadline = Date.now() + 10_000
  let evidence
  while (Date.now() < deadline) {
    evidence = inspectLaneLockWait(pid)
    if (evidence.state === state) return evidence
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`wait evidence did not reach ${state}: ${JSON.stringify(evidence)}`)
}

function spawnSealedWaiter(root: string) {
  const fake = join(root, 'opencode')
  // Unconditional network seal: this is a copied shell, never a model CLI, even under mutation.
  copyFileSync('/bin/sh', fake)
  chmodSync(fake, 0o755)
  mkdirSync(join(root, 'lock.d'))
  writeFileSync(join(root, 'lock.d/holder.json'), JSON.stringify({ pid: process.pid,
    startTime: processStartTime(process.pid), pidNamespace: currentPidNamespace(), startedAt: new Date().toISOString() }))
  const script = '"$1" "$2" run --wait-s 20 -- "$1" -e "process.exit(0)"; sleep 30; exit 0'
  const env = { ...process.env, WT_SUITE_LOCK_DIR: root, WT_SUITE_LOCK_BROKER: '', WT_SUITE_LOCK: '1', WT_SUITE_LEASE: '' }
  const child = spawn(fake, ['-c', script, 'sealed-waiter', process.execPath, join(REPO_ROOT, 'plugin/bin/wt-suite-lock.mjs')], { env, stdio: 'ignore', detached: true })
  if (!child.pid) throw new Error('waiter has no pid')
  return child
}

async function stopSealedWaiter(child: ChildProcess) {
  const exited = childExit(child)
  if (child.pid && sealedGroupAlive(child)) {
    process.kill(-child.pid, 'SIGTERM')
  }
  await exited
  // The shell exits before the lock program it started, which still writes its release into the test's folder.
  const deadline = Date.now() + 10_000
  while (sealedGroupAlive(child) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20))
  expect(sealedGroupAlive(child), 'owned process group must drain before fixture removal').toBe(false)
}

function sealedGroupAlive(child: ChildProcess): boolean {
  if (!child.pid) return false
  try {
    process.kill(-child.pid, 0)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
    throw error
  }
}

it.skipIf(process.platform !== 'linux')('real queued suite waiter is excluded, then counted again when its command runs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wt-lane-lock-wait-'))
  roots.push(root)
  const child = spawnSealedWaiter(root)
  try {
    await awaitWaitVerdict(child.pid!, 'waiting')
    // The waiter wakes for an instant to look at its turn; the counter then rightly counts it, so look again.
    await vi.waitFor(() => expect(countLaneProcessesReal(['opencode'], [child.pid]))
      .toMatchObject({ state: 'ok', count: 0, liveCount: 1, excludedCount: 1 }), { timeout: 10_000, interval: 25 })
    rmSync(join(root, 'lock.d'), { recursive: true })
    await awaitWaitVerdict(child.pid!, 'unknown')
    expect(countLaneProcessesReal(['opencode'], [child.pid])).toMatchObject({ state: 'ok', count: 1, excludedCount: 0 })
  } finally {
    await stopSealedWaiter(child)
  }
  expect(sealedGroupAlive(child)).toBe(false)
})

// Two-arc contention fixtures, at module scope so the test body stays under the size limit.
// Arc A waits for a marker file, then execs the fake lane so its pid becomes a process named
// exactly `opencode`. Arc B is the launcher under test, given only arc A's pid as owned.
async function startArcA(root: string) {
  const { executable: fake, args: fakeArgs } = prepareFakeLane(root)
  const marker = join(root, 'start-lane')
  const arcA = trackOwned(spawn('/bin/sh', ['-c', 'while [ ! -e "$1" ]; do sleep 0.02; done; shift; exec "$@"', 'arc-a', marker, fake, ...fakeArgs], { stdio: 'ignore' }))
  if (!arcA.pid) throw new Error('arc A has no pid')
  await new Promise<void>((resolve, reject) => {
    arcA.once('spawn', resolve)
    arcA.once('error', reject)
  })
  return { arcA: arcA as ChildProcess & { pid: number }, fake, marker }
}

function arcBCaller(arcAPid: number) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    WT_LANE_MAX_CONCURRENT: '1',
    WT_LANE_SATURATION_TEST_MODE: '1',
    WT_LANE_SATURATION_TEST_PIDS: String(arcAPid),
  }
  delete env.WT_LANE_ENFORCE_MODE // real default: deny
  return () =>
    spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'opencode run --model openai/gpt-5.4 review < /dev/null' } }),
      encoding: 'utf8',
      env,
    })
}

type ArcBResult = ReturnType<ReturnType<typeof arcBCaller>>

function expectAllowedSilently(res: ArcBResult, stderrNeedle: string) {
  expect(res.status).toBe(0)
  expect(`${res.stdout ?? ''}`.trim()).toBe('')
  expect(res.stderr).toContain(stderrNeedle)
}

function expectRefusedAtBound(res: ArcBResult) {
  expect(res.status).toBe(0)
  const parsed = JSON.parse(res.stdout || '{}')
  expect(parsed?.hookSpecificOutput?.permissionDecision).toBe('deny')
  const reason = String(parsed?.hookSpecificOutput?.permissionDecisionReason ?? '')
  expect(reason).toContain('REFUSED, not merely flagged')
  expect(reason).toContain('at or past its bound')
}

describe('wt-lane-saturation-hook.mjs', () => {
  // This is the one test in this suite that exercises the real `pgrep`
  // mechanism; it is deliberately restricted to PIDs this test spawned and whose argv it
  // verifies, so unrelated `opencode`/`codex` processes cannot affect it. If `pgrep` itself is
  // unavailable it skips rather than fails. This is NOT a silent flake tolerance — it is a
  // documented, deliberate scope limitation.
  it('counts by exact process name in the real pgrep path, restricted to child pids and argv the test owns', async ({ skip }) => {
    const available = countLaneProcessesReal(['opencode'], [])
    if (available.state === 'unknown') {
      skip()
      return
    }

    const root = mkdtempSync(join(tmpdir(), 'wt-lane-real-'))
    roots.push(root)
    const { executable: fake, args: fakeArgs } = prepareFakeLane(root)
    const marker = join(root, 'marker.sh')
    writeFileSync(marker, '#!/bin/sh\n# opencode run --model x\nsleep 30\n')
    chmodSync(marker, 0o755)

    const laneChild = trackOwned(spawn(fake, fakeArgs, { stdio: 'ignore' }))
    if (!laneChild.pid) throw new Error('lane child has no pid')
    await waitForOwnedLane(laneChild.pid, fake)
    let shellChild: ChildProcess | null = null

    try {
      const withLane = countLaneProcessesReal(['opencode'], [laneChild.pid])
      expect(withLane.state).toBe('ok')
      if (withLane.state === 'ok') expect(withLane).toMatchObject({ count: 1, pids: [laneChild.pid] })

      shellChild = trackOwned(spawn('/bin/sh', [marker], { stdio: 'ignore' }))
      if (!shellChild.pid) throw new Error('shell child has no pid')

      const withShellMention = countLaneProcessesReal(['opencode'], [laneChild.pid, shellChild.pid])
      expect(withShellMention.state).toBe('ok')
      if (withShellMention.state === 'ok') expect(withShellMention).toMatchObject({ count: 1, pids: [laneChild.pid] })
    } finally {
      if (shellChild?.pid) {
        verifyOwnedArgv(shellChild, '/bin/sh')
        const exited = childExit(shellChild)
        shellChild.kill('SIGTERM')
        await exited
      }
      await stopOwnedChild(laneChild, fake)
    }
  })
})

describe('wt-lane-saturation-hook.mjs', () => {
  it('the CLI wrapper stays silent on a non-lane command and exits 0', () => {
    const res = spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls -la' } }),
      encoding: 'utf8',
      env: process.env,
    })
    expect(`${res.stdout ?? ''}${res.stderr ?? ''}`).toBe('')
    expect(res.status).toBe(0)
  })

  it('an empty or malformed owned-pid control cannot hide a real lane process from the limiter', async ({ skip }) => {
    const available = countLaneProcessesReal(['opencode'], [])
    if (available.state === 'unknown') {
      skip()
      return
    }
    const root = mkdtempSync(join(tmpdir(), 'wt-lane-empty-owned-'))
    roots.push(root)
    const { executable: fake, args: fakeArgs } = prepareFakeLane(root)
    const lane = trackOwned(spawn(fake, fakeArgs, { stdio: 'ignore' }))
    if (!lane.pid) throw new Error('lane child has no pid')
    await waitForOwnedLane(lane.pid, fake)

    try {
      for (const pids of ['', 'not-a-pid', `${lane.pid},broken`]) {
        const res = spawnSync(process.execPath, [HOOK], {
          input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'opencode run -m x < /dev/null' } }),
          encoding: 'utf8',
          env: { ...process.env, WT_LANE_MAX_CONCURRENT: '1', WT_LANE_SATURATION_TEST_MODE: '1', WT_LANE_SATURATION_TEST_PIDS: pids },
        })
        expect(JSON.parse(res.stdout || '{}')?.hookSpecificOutput?.permissionDecision, pids).toBe('deny')
        expect(res.stderr).toContain('LANE SATURATION TEST MODE')
        expect(res.stderr).toContain(`WT_LANE_SATURATION_TEST_PIDS=${pids}`)
      }
    } finally {
      await stopOwnedChild(lane, fake)
    }
  })
})

describe('wt-lane-saturation-hook.mjs', () => {
  it.skipIf(process.platform === 'win32')('treats malformed pgrep output as unknown instead of a false zero [requires a POSIX pgrep executable fixture]', () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-lane-malformed-pgrep-'))
    roots.push(root)
    const pgrep = join(root, 'pgrep')
    writeFileSync(pgrep, '#!/bin/sh\nprintf "not-a-pid\\n"\n')
    chmodSync(pgrep, 0o755)

    const res = spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'opencode run -m x < /dev/null' } }),
      encoding: 'utf8',
      env: { ...process.env, PATH: root },
    })

    expect(res.stdout).toContain('lane usage NOT MEASURED')
    expect(res.stdout).toContain('malformed pid')
    expect(res.stdout).not.toContain('permissionDecision')
  })

  // Now that this guard can DENY, a broken entry path must fail OPEN, never closed — an
  // uncaught exception here silently blocking every lane call on the machine would be a
  // worse outcome than the contention this guard exists to prevent. Uses the fail-open
  // self-test seam (WT_FAIL_OPEN_TRACE_SELF_TEST) shared by every deny-capable guard in
  // this directory, so this is a real exercise of the same code path they all use, not a
  // bespoke fixture.
  it('fails OPEN (allows, never denies) when the entry path throws — real self-test seam, no mock', () => {
    const res = spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'opencode run -m x < /dev/null' } }),
      encoding: 'utf8',
      env: { ...process.env, WT_FAIL_OPEN_TRACE_SELF_TEST: 'wt-lane-saturation-hook.mjs' },
    })
    expect(res.status).toBe(0)
    expect(res.stdout ?? '').toBe('') // no deny JSON, no advisory text — silent allow
    expect(res.stderr ?? '').toContain('wt-lane-saturation-hook.mjs: FAILED OPEN')
  })
})

describe('wt-lane-saturation-hook.mjs', () => {
  // ── Manufactured two-arc contention proof ─────────────────────────────────────────────
  //
  // The discriminating requirement this guard is held to: seeing, on a case built
  // deliberately, BOTH (a) a second launcher genuinely bounds itself or waits because the
  // lane is saturated, and (b) the lane stays usable by both arcs with no lost work. A
  // mechanism that has never met real contention is not proven — a green suite of mocked
  // branches does not settle that on its own, because a mock agrees with whatever the test
  // author already believed.
  //
  // This drives the REAL CLI script (HOOK) — spawned exactly as the harness's PreToolUse
  // dispatcher would invoke it, stdin JSON in, stdout JSON out — through the REAL
  // pgrep-backed counting path, against a REAL process named exactly `opencode` — the same
  // positive-control technique as the delta test above — playing "arc A" (already
  // occupying the lane) against "arc B" (the launcher under test). ⚠ SCOPE, stated
  // honestly: this proves the HOOK's own decision (does it emit permissionDecision:'deny'
  // under real contention, and allow again once it drains) — it does not drive Claude
  // Code's actual dispatcher or a real `opencode run` process for arc B, so it cannot by
  // itself prove the harness obeys a `deny` decision (that is the harness's own contract,
  // not this hook's). "No call ever executes past the bound" is verified at the level this
  // hook controls: arc B's own `opencode run` process is never spawned by a refused call.
  // Skips (never fails) if pgrep is unavailable, for the same documented reason as above.
  it('two-arc contention: the hook denies arc B while arc A saturates the lane, and allows again once arc A drains — arc B is never itself spawned by a refused call', async ({ skip }) => {
    // Prove pgrep exists before manufacturing contention. The hook below receives only the
    // owned PID, so ambient opencode/codex processes cannot alter either decision.
    const available = countLaneProcessesReal(LANE_PROCESS_NAMES, [])
    if (available.state === 'unknown') {
      skip()
      return
    }

    const root = mkdtempSync(join(tmpdir(), 'wt-lane-contend-'))
    roots.push(root)
    const { arcA, fake, marker } = await startArcA(root)
    const callArcB = arcBCaller(arcA.pid)

    // --- direction (b), first half: UNCONTENDED — arc B must pass through untouched. This
    // is the false-deny check the closing criterion's own "no lost work" half depends on:
    // a guard that denies normal, uncontended usage is worse than the problem it fixes.
    expectAllowedSilently(callArcB(), 'WT_LANE_SATURATION_TEST_PIDS') // silent = allowed, no deny JSON

    // --- arc A saturates the lane: one real process, named exactly `opencode`, alive.
    writeFileSync(marker, 'start')

    try {
      await waitForOwnedLane(arcA.pid, fake)

      // --- direction (a): arc B is now DENIED — it must genuinely be refused, not merely
      // told. This is the harness-level refusal (permissionDecision:'deny'); arc B's
      // ACTUAL `opencode run` process is never spawned by this refused call — which is
      // exactly what "no lost work" (direction b) requires: a denied call cannot time out,
      // because it never started.
      expectRefusedAtBound(callArcB())
    } finally {
      await stopOwnedChild(arcA, fake)
    }

    // --- direction (b), second half: arc A has DRAINED — the lane stays USABLE for arc B,
    // which now proceeds exactly as it would have without ever having lost a batch: no
    // retry loop, no accumulated state, no manual intervention. The child's `exit` event above
    // is the drain signal; no wall-clock sleep guesses when SIGTERM has taken effect.
    expectAllowedSilently(callArcB(), `WT_LANE_SATURATION_TEST_PIDS=${arcA.pid}`)
  })
})
