import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { cpSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, existsSync } from 'node:fs'
import { spawn } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { observeDirectory, waitForStarted } from './suite-lock-admission-events.mjs'
import { childClosed } from './suite-lock-admission-fixtures.mjs'

// Purpose: real SIGSTOP/SIGKILL of an owned watchdog must leave its covered process alive.
const scratch = mkdtempSync(path.join(os.tmpdir(), 'admission-watchdog-'))
const source = process.env.WT_ADMISSION_BIN ?? path.resolve(import.meta.dirname, '../../plugin/bin')
cpSync(source, path.join(scratch, 'bin'), { recursive: true })
mkdirSync(path.join(scratch, '.claude-plugin'))
cpSync(path.join(source, '../.claude-plugin/plugin.json'), path.join(scratch, '.claude-plugin/plugin.json'))
const reservationFile = path.join(scratch, 'bin/lib/host/suite-lock-reservations.mjs')
const text = readFileSync(reservationFile, 'utf8')
const anchor = '      startWatchdog(lease.root, state)\n      publish(lease.root, state)'
assert.ok(text.includes(anchor))
writeFileSync(reservationFile, text.replace(anchor, `      state.maintenanceProof = (state.maintenanceProof ?? 0) + 1
` + anchor + `
      if (existsSync(path.join(lease.root, 'silence-seeded'))) {
        const proof = path.join(lease.root, 'silence-observed')
        writeFileSync(proof + '.tmp', JSON.stringify({ healthy, prior, watchdog: state.watchdog,
          published: readReservationState(lease.root).maintenanceProof === state.maintenanceProof }))
        renameSync(proof + '.tmp', proof)
      }`))
writeFileSync(path.join(scratch, 'bin/lib/host/suite-lock-machine.mjs'), `
export const readSuiteMachine = () => ({ cores:8, memMiB:7000, load:0, loadLimit:8, availableMiB:8000, floorMiB:1000 });
export const reservationHostSupported = () => true;
export const isWsl = () => false;
export const startWindowsMemoryReader = () => { throw new Error('unexpected Windows reader') };
`)
const reservations = await import(pathToFileURL(reservationFile))
const { claimSuiteSection, RECLAIM_BUSY } = await import(pathToFileURL(path.join(scratch, 'bin/lib/host/suite-lock-section.mjs')))
const { claimOwnedSuiteSection } = await import(pathToFileURL(path.join(scratch, 'bin/lib/host/suite-lock-owned-section.mjs')))
after(() => rmSync(scratch, { recursive: true, force: true }))

function launch(root) {
  mkdirSync(root)
  writeFileSync(path.join(root, 'admission-reservation.enabled'), '')
  const marker = path.join(root, 'child-started')
  const child = spawn(process.execPath, [path.join(scratch, 'bin/wt-suite-lock.mjs'), 'run', '--', process.execPath, '-e',
    `require('fs').writeFileSync(${JSON.stringify(marker)},'started');setInterval(()=>{},1000)`], {
    stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, WT_SUITE_LOCK_DIR: root,
      WT_SUITE_LOCK_JOB_CLASS: 'fixture', WT_SUITE_LEASE: '', WT_SUITE_LOCK_BROKER: '', WT_SUITE_LOCK: '1' },
  })
  child.stderr.resume()
  return { child, marker, ended: childClosed(child) }
}

// The signal is sent while this test holds both writer locks. At a random instant the watchdog could hold one itself:
// stopped, it keeps it for good; killed, it leaves it behind for RECLAIM_DIR_STALE_MS (60 s).
async function signalBetweenWrites(root, child, send) {
  await observeDirectory(root, () => claimSuiteSection(root, () => claimOwnedSuiteSection(root, 'reservation-write.d', () => {
    assert.ok(existsSync(path.join(root, 'reclaim.d')) && existsSync(path.join(root, 'reservation-write.d', 'owner.json')),
      'the signal must be sent under both production writer locks')
    send()
    return true
  })) !== RECLAIM_BUSY, child)
}

function seedSilence(root) {
  const state = reservations.readReservationState(root)
  // Stale for sensors (5 s), fresh for replacement (15 s).
  state.watchdog.heartbeat = Date.now() - 8000
  const temporary = path.join(root, 'silence.tmp')
  writeFileSync(temporary, JSON.stringify(state)); renameSync(temporary, path.join(root, 'reservations.json'))
  writeFileSync(path.join(root, 'silence-seeded'), '')
}

function watchdogReplaced(state, pid) {
  const watchdog = state?.watchdog
  return Boolean(watchdog && watchdog.pid !== pid)
}

test('replacement observation requires a published watchdog with a new pid', () => {
  assert.equal(watchdogReplaced(null, 123), false, 'absent state must not acknowledge watchdog replacement')
  assert.equal(watchdogReplaced({}, 123), false)
  assert.equal(watchdogReplaced({ watchdog: { pid: 123 } }, 123), false)
  assert.equal(watchdogReplaced({ watchdog: { pid: 456 } }, 123), true)
})

async function exercise(root, run, action, pid) {
  if (action === 'pause') {
    await signalBetweenWrites(root, run.child, () => { process.kill(pid, 'SIGSTOP'); seedSilence(root) })
    await observeDirectory(root, () => existsSync(path.join(root, 'silence-observed')), run.child)
    const observed = JSON.parse(readFileSync(path.join(root, 'silence-observed'), 'utf8'))
    assert.equal(observed.published, true, 'silence acknowledgement must follow maintenance publication')
    assert.equal(observed.healthy, false, 'eight seconds of silence must mark sensors stale')
    assert.equal(observed.watchdog.pid, pid, 'eight seconds of silence must not replace the paused watchdog')
    assert.equal(reservations.readReservationState(root).watchdog.pid, pid, 'maintenance must publish the original watchdog')
    assert.equal(run.child.exitCode, null, 'eight seconds of watchdog silence must not stop a healthy child')
    process.kill(pid, 'SIGCONT')
  } else {
    await signalBetweenWrites(root, run.child, () => process.kill(pid, 'SIGKILL'))
    await observeDirectory(root, () => watchdogReplaced(reservations.readReservationState(root), pid), run.child)
    assert.equal(run.child.exitCode, null, 'watchdog death must not stop a healthy child')
  }
  assert.ok(reservations.readReservationState(root).holders.every((entry) => !entry.stop), 'supervision loss journals no memory stop')
  const journal = readFileSync(path.join(root, 'journal.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  assert.ok(journal.every((row) => row.cause !== 'memory-pressure'), 'watchdog loss must journal no memory stop')
}

for (const action of ['pause', 'kill']) test(`R6 real watchdog ${action} never stops its healthy child`,
  { skip: process.platform === 'win32', timeout: 120_000 }, async () => {
    const root = path.join(scratch, action)
    const run = launch(root)
    let pid
    try {
      await waitForStarted(root, run.marker, run.child)
      pid = reservations.readReservationState(root).watchdog.pid
      await exercise(root, run, action, pid)
    } finally {
      if (action === 'pause' && pid) { try { process.kill(pid, 'SIGCONT') } catch { /* fixture ended */ } }
      run.child.kill('SIGTERM')
      await run.ended
      const watchdog = reservations.readReservationState(root)?.watchdog.pid
      if (watchdog) { try { process.kill(watchdog, 'SIGKILL') } catch { /* fixture ended */ } }
    }
  })
