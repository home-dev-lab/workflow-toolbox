// integration: competing reclaimers and grant-before-spawn crashes require kernel process ownership.
import assert from 'node:assert/strict'
import { test, after } from 'node:test'
import { cpSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync, existsSync } from 'node:fs'
import { spawn } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const scratch = mkdtempSync(path.join(os.tmpdir(), 'suite-recovery-'))
const source = process.env.WT_ADMISSION_BIN ?? path.resolve(import.meta.dirname, '../../plugin/bin')
cpSync(source, path.join(scratch, 'bin'), { recursive: true })
mkdirSync(path.join(scratch, '.claude-plugin'))
cpSync(path.join(source, '../.claude-plugin/plugin.json'), path.join(scratch, '.claude-plugin/plugin.json'))
const url = (name) => pathToFileURL(path.join(scratch, 'bin', name)).href
const reservations = await import(url('lib/host/suite-lock-reservations.mjs'))
const { currentPidNamespace, processStartTime } = await import(url('lib/host/pid-namespace.mjs'))
const children = new Set()
const roots = []
const healthy = { cores: 8, memMiB: 7000, load: 0, loadLimit: 8, availableMiB: 8000, floorMiB: 1000 }
writeFileSync(path.join(scratch, 'bin/lib/host/suite-lock-machine.mjs'), `
export const readSuiteMachine = () => (${JSON.stringify(healthy)});
export const reservationHostSupported = () => true;
export const isWsl = () => false;
export const startWindowsMemoryReader = () => { throw new Error('unexpected Windows reader in fixture') };
`)
const identity = () => ({ pid: process.pid, startTime: processStartTime(process.pid), pidNamespace: currentPidNamespace() })
const pause = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))
after(() => {
  for (const child of children) child.kill('SIGKILL')
  for (const root of roots) {
    const state = reservations.readReservationState(root)
    if (state?.watchdog?.pid !== process.pid) { try { process.kill(state.watchdog.pid, 'SIGKILL') } catch { /* fixture ended */ } }
  }
  rmSync(scratch, { recursive: true, force: true })
})

async function until(check, message, timeout = 5000) {
  const end = Date.now() + timeout
  while (Date.now() < end) { if (check()) return; await pause() }
  assert.fail(message)
}

function fixture(name, holders = []) {
  const root = path.join(scratch, name)
  mkdirSync(path.join(root, 'queue.d'), { recursive: true })
  writeFileSync(path.join(root, 'admission-reservation.enabled'), '')
  roots.push(root)
  const state = { version: 1, generation: name, holders, bypasses: {}, createdAt: Date.now(),
    watchdog: { ...identity(), heartbeat: Date.now() } }
  writeFileSync(path.join(root, 'reservations.json'), JSON.stringify(state))
  return { root, state }
}

async function deadWriter(root, name, owner = true) {
  const directory = path.join(root, name)
  const script = `const f=require('fs');(async()=>{const m=await import(${JSON.stringify(url('lib/host/suite-lock-owned-section.mjs'))});
if(${owner}&&m.claimOwnedSuiteSection){m.claimOwnedSuiteSection(${JSON.stringify(root)},${JSON.stringify(name)},()=>{process.stdout.write('ready');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,60000)});return}
f.mkdirSync(${JSON.stringify(directory)});${owner ? `f.writeFileSync(${JSON.stringify(path.join(directory, 'owner.json'))},JSON.stringify({pid:process.pid,pidNamespace:${JSON.stringify(currentPidNamespace())}}));` : ''}process.stdout.write('ready');setInterval(()=>{},1000)})()`
  const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] })
  children.add(child)
  await new Promise((resolve) => child.stdout.once('data', resolve))
  child.kill('SIGKILL')
  await new Promise((resolve) => child.once('exit', resolve))
  children.delete(child)
  if (!owner) utimesSync(directory, new Date(0), new Date(0))
}

test('R8 two concurrent reclaimers cannot both enter the writer section', async () => {
  const { root } = fixture('concurrent-reclaim')
  await deadWriter(root, 'reservation-write.d')
  const barrier = path.join(root, 'go')
  const script = `import * as f from 'node:fs';const m=await import(${JSON.stringify(url('lib/host/suite-lock-owned-section.mjs'))});
process.stdout.write('ready');while(!f.existsSync(${JSON.stringify(barrier)}))await new Promise(r=>setTimeout(r,5));
let result;const entered=${JSON.stringify(path.join(root, 'entered'))},release=${JSON.stringify(path.join(root, 'release'))};
while(!f.existsSync(entered)){result=m.claimOwnedSuiteSection(${JSON.stringify(root)},'reservation-write.d',()=>{f.writeFileSync(entered,String(process.pid),{flag:'wx'});process.stdout.write('entered');const end=Date.now()+5000;while(!f.existsSync(release)&&Date.now()<end)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);return true});if(result===true)break;await new Promise(r=>setTimeout(r,5+Math.random()*10))}process.stdout.write(result===true?'done':'busy');`
  const runs = [0, 1].map(() => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] })
    children.add(child)
    let output = ''
    child.stdout.on('data', (chunk) => { output += chunk })
    return { child, output: () => output, ended: new Promise((resolve) => child.once('exit', resolve)) }
  })
  await until(() => runs.every((run) => run.output().includes('ready')), 'reclaimers must reach the barrier')
  writeFileSync(barrier, '')
  try {
    await until(() => runs.some((run) => run.output().includes('busy') || run.child.exitCode !== null),
      'second reclaimer must finish while the winner retains the section')
  } finally { writeFileSync(path.join(root, 'release'), '') }
  assert.deepEqual(await Promise.all(runs.map((run) => run.ended)), [0, 0])
  assert.equal(runs.filter((run) => run.output().includes('entered')).length, 1, 'exactly one concurrent reclaimer enters')
  for (const run of runs) children.delete(run.child)
})

test('R8 a launcher killed after grant before spawn is reconciled', { skip: process.platform === 'win32' }, async () => {
  const { root } = fixture('grant-before-spawn')
  const ready = path.join(root, 'granted')
  const script = `import * as f from 'node:fs';const m=await import(${JSON.stringify(url('lib/suite-lock.mjs'))});
const lease=await m.acquireSuiteLock({root:${JSON.stringify(root)},reservation:true,argv:['fixture'],env:{},pollMs:10,waitS:5,readMachine:()=>(${JSON.stringify(healthy)})});
f.writeFileSync(${JSON.stringify(ready)},lease.holder.leaseId);process.kill(process.pid,'SIGSTOP');setInterval(()=>{},1000);`
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: 'inherit' })
  children.add(child)
  const ended = new Promise((resolve) => child.once('exit', resolve))
  await until(() => existsSync(ready), 'launcher must publish the grant before the crash')
  child.kill('SIGKILL')
  await ended
  children.delete(child)
  reservations.watchReservationMemory(root, healthy)
  assert.equal(reservations.readReservationState(root).holders.length, 0, 'grant-before-spawn crash must not retain capacity')
  assert.equal(existsSync(path.join(root, 'lock.d')), false)
})
