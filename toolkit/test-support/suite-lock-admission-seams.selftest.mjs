import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { EventEmitter } from 'node:events'
import { observeDirectory, startedWriter } from './suite-lock-admission-events.mjs'

const source = readFileSync(new URL('../../plugin/bin/lib/host/suite-lock-reservations.mjs', import.meta.url), 'utf8')
const declaration = (name) => source.match(new RegExp(`function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?\\n\\}`))?.[0]
const functions = ['startWatchdog', 'watchdogTimestamp', 'launchWatchdog', 'admissionMachine', 'machineReading', 'reservationSensorsFresh',
  'recentSample', 'fallbackMachine', 'freshWindowsSample'].map(declaration).join('\n')

function runtime(extra = {}, code = functions) {
  const calls = []
  const child = { pid: 123, on: (...args) => { calls.push(['on', args[0]]); child.error = args[1] }, unref: () => calls.push(['unref']) }
  const context = { Date: { now: () => { calls.push(['now']); return 20_000 } }, WATCHDOG_STALE_MS: 5000,
    watchdogProvesGone: () => false, openSync: (...args) => { calls.push(['open', ...args]); return 9 },
    closeSync: (...args) => calls.push(['close', ...args]), path, process: { execPath: 'node', env: { WT_LAUNCHER_AGENT: 'fixture', KEEP: 'yes' },
      stderr: { write: (line) => calls.push(['stderr', line]) } },
    spawn: (...args) => { calls.push(['spawn', ...args]); return child }, fileURLToPath: (url) => { calls.push(['script', url.href]); return 'watchdog.mjs' },
    URL, processStartTime: (pid) => { calls.push(['identity', pid]); return 7 }, currentPidNamespace: () => 'fixture', ...extra }
  const api = vm.runInNewContext(`${code.replaceAll('import.meta.url', JSON.stringify(import.meta.url))};({startWatchdog,admissionMachine})`, context)
  return { ...api, calls, child }
}

test('started publication hides deliberately split content until atomic rename', () => {
  const root = '/fixture/publication', file = `${root}/started`, files = new Map()
  const payload = JSON.stringify({ complete: 'value' })
  const calls = []
  const publish = vm.runInNewContext(`${startedWriter};publishStarted`, { process: { pid: 42 }, fs: {
    writeFileSync: (target, content) => {
      calls.push(['write', target])
      files.set(target, content.slice(0, 5))
      assert.equal(files.has(file), false, 'partial started JSON must remain unpublished')
      files.set(target, content)
      assert.equal(files.has(file), false, 'complete content must remain unpublished until rename')
    }, renameSync: (temporary, target) => {
      calls.push(['rename', temporary, target])
      files.set(target, files.get(temporary)); files.delete(temporary)
    },
  } })
  publish(file, payload)
  assert.deepEqual(calls, [['write', `${file}.42.tmp`], ['rename', `${file}.42.tmp`, file]])
  assert.deepEqual(JSON.parse(files.get(file)), { complete: 'value' })
  assert.equal(files.size, 1, 'rename must remove the temporary identity')
})

const baseStart = `function startWatchdog(root, state) {
  if (state.watchdog && !watchdogProvesGone(state.watchdog)
    && Date.now() - (state.watchdog.heartbeat || state.watchdog.startedAt || state.createdAt) <= 15_000) return
  const log = openSync(path.join(root, 'watchdog.log'), 'a', 0o600)
  const env = { ...process.env, WT_SUITE_LEASE: '' }
  delete env.WT_LAUNCHER_AGENT
  let child
  try {
    child = spawn(process.execPath, [fileURLToPath(new URL('./suite-lock-watchdog.mjs', import.meta.url)), root, state.generation],
      { detached: true, stdio: ['ignore', log, log], env })
  } finally { closeSync(log) }
  child.on('error', (error) => process.stderr.write(\`wt-suite-lock: watchdog unavailable (\${error.code}); reservation admission closed\\n\`))
  child.unref()
  state.watchdog = { pid: child.pid, startTime: processStartTime(child.pid), pidNamespace: currentPidNamespace(), heartbeat: 0, startedAt: Date.now() }
}`

function traceStart(code, watchdog, failure) {
  const api = runtime(failure ? { spawn: () => { throw new Error('spawn failed') } } : {}, code)
  const state = { generation: 'generation', createdAt: 1, watchdog }
  let error
  try { api.startWatchdog('root', state) } catch (caught) { error = caught.message }
  return JSON.parse(JSON.stringify({ state, calls: api.calls, error }))
}

test('default watchdog extraction preserves base outputs errors and ordered effects', () => {
  const base = functions.replace(declaration('startWatchdog'), baseStart)
  for (const watchdog of [undefined, { pid: 123, heartbeat: 19_000 }, { pid: 123, heartbeat: 1 },
    { pid: 123, heartbeat: 0, startedAt: 19_000 }]) {
    for (const failure of [false, true]) {
      assert.deepEqual(traceStart(functions, watchdog, failure), traceStart(base, watchdog, failure))
    }
  }
})

test('injected freshness remains independent of a wall clock beyond five seconds', () => {
  const api = runtime({ readSuiteMachine: () => ({ cores: 4 }) })
  const state = { watchdog: { pid: 123, heartbeat: 1000 }, createdAt: 1000 }
  const options = { now: () => 1000, launchWatchdog: () => assert.fail('fresh injected supervisor must not launch') }
  api.startWatchdog('root', state, options)
  assert.equal(api.admissionMachine(state, options).fallbackExclusive, undefined, 'injected heartbeat must authorize sharing beyond the real deadline')
  assert.deepEqual(api.calls, [], 'injected freshness must not read the wall clock')
})

test('default freshness reads Date.now and the default launcher invokes the spawn double', () => {
  const api = runtime({ readSuiteMachine: () => ({ cores: 4 }) })
  const state = { generation: 'generation', watchdog: { pid: 123, heartbeat: 1000 }, createdAt: 1000 }
  api.startWatchdog('root', state)
  const spawn = api.calls.find(([name]) => name === 'spawn')
  assert.ok(spawn, 'default path must invoke the watchdog spawn double')
  assert.equal(new URL(api.calls.find(([name]) => name === 'script')[1]).pathname.split('/').at(-1),
    'suite-lock-watchdog.mjs', 'default launcher must resolve suite-lock-watchdog.mjs')
  assert.deepEqual(JSON.parse(JSON.stringify(spawn)), ['spawn', 'node', ['watchdog.mjs', 'root', 'generation'],
    { detached: true, stdio: ['ignore', 9, 9], env: { KEEP: 'yes', WT_SUITE_LEASE: '' } }])
  assert.equal(api.admissionMachine(state, {}).fallbackExclusive, true, 'default sensor clock must use Date.now')
  assert.equal(api.calls.filter(([name]) => name === 'now').length, 3)
})

test('default sensor clock accepts a wall-time fresh heartbeat before any launch', () => {
  const api = runtime({ readSuiteMachine: () => ({ cores: 4 }) })
  assert.equal(api.admissionMachine({ watchdog: { heartbeat: 19_000 } }, {}).fallbackExclusive,
    undefined, 'wall-time fresh heartbeat must authorize sharing without an injected clock')
})

test('injected launch timestamp expires with the injected clock', () => {
  const api = runtime()
  const state = { generation: 'generation' }
  let now = 1000
  let launches = 0
  const options = { now: () => now, launchWatchdog: () => { launches++; return { pid: 456 } } }
  api.startWatchdog('root', state, options)
  assert.equal(state.watchdog.heartbeat, 0)
  now += 15_001
  api.startWatchdog('root', state, options)
  assert.equal(launches, 2, 'injected clock must replace an expired launch with heartbeat zero')
  assert.equal(state.watchdog.startedAt, now, 'launch timestamp must use the injected clock')
})

test('default launcher reports asynchronous child errors exactly', () => {
  const api = runtime()
  api.startWatchdog('root', { generation: 'generation' })
  api.child.error({ code: 'ENOENT' })
  assert.deepEqual(api.calls.filter(([name]) => name === 'stderr'), [
    ['stderr', 'wt-suite-lock: watchdog unavailable (ENOENT); reservation admission closed\n'],
  ], 'asynchronous watchdog error must preserve the exact admission-closed diagnostic')
})

test('directory observation rejects an exited child and removes its listener', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'publication-exit-'))
  const child = new EventEmitter()
  try {
    const ready = observeDirectory(root, () => false, child)
    assert.equal(child.listenerCount('exit'), 1, 'observation must cancel when the child exits')
    child.emit('exit', 1)
    await assert.rejects(ready, /process exited \(1\) before covered command publication/)
    assert.equal(child.listenerCount('exit'), 0, 'exit must remove the observation listener')
  } finally { child.emit('close', 1); rmSync(root, { recursive: true, force: true }) }
})

test('directory observation rejects a child that already exited', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'publication-ended-'))
  const child = Object.assign(new EventEmitter(), { exitCode: 1 })
  try {
    await assert.rejects(observeDirectory(root, () => false, child), /process exited \(1\) before covered command publication/)
    assert.equal(child.listenerCount('exit'), 0)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('optional watchdog launcher receives the root and generation', () => {
  const api = runtime()
  const state = { generation: 'generation' }
  const calls = []
  api.startWatchdog('root', state, { launchWatchdog: (...args) => { calls.push(args); return { pid: 456 } } })
  assert.deepEqual(calls, [['root', 'generation']])
  assert.equal(state.watchdog.pid, 456)
  assert.equal(api.calls.some(([name]) => name === 'spawn'), false)
})
