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
const anchor = '      startWatchdog(lease.root, state)'
assert.ok(text.includes(anchor))
writeFileSync(reservationFile, text.replace(anchor,
  "      if (state.watchdog.heartbeat === 1) writeFileSync(path.join(lease.root, 'silence-observed'), '')\n" + anchor))
writeFileSync(path.join(scratch, 'bin/lib/host/suite-lock-machine.mjs'), `
export const readSuiteMachine = () => ({ cores:8, memMiB:7000, load:0, loadLimit:8, availableMiB:8000, floorMiB:1000 });
export const reservationHostSupported = () => true;
export const isWsl = () => false;
export const startWindowsMemoryReader = () => { throw new Error('unexpected Windows reader') };
`)
const reservations = await import(pathToFileURL(reservationFile))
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

async function exercise(root, run, action, pid) {
  process.kill(pid, action === 'pause' ? 'SIGSTOP' : 'SIGKILL')
  if (action === 'pause') {
    const state = reservations.readReservationState(root)
    // Synthetic silence exceeds eight seconds; acknowledgement comes from maintenance, not a sleep.
    state.watchdog.heartbeat = 1
    state.watchdog.startedAt = Date.now() + 60_000
    const temporary = path.join(root, 'silence.tmp')
    writeFileSync(temporary, JSON.stringify(state)); renameSync(temporary, path.join(root, 'reservations.json'))
    await observeDirectory(root, () => existsSync(path.join(root, 'silence-observed')), run.child)
    assert.equal(run.child.exitCode, null, 'eight seconds of watchdog silence must not stop a healthy child')
    process.kill(pid, 'SIGCONT')
  } else {
    await observeDirectory(root, () => reservations.readReservationState(root)?.watchdog.pid !== pid, run.child)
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
