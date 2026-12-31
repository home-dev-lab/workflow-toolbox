import { appendTo } from '../../../test-support/captured-output.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { memoryFiles } from './helpers/unit-memory-files.mjs'
import { moduleSandbox } from './helpers/module-sandbox.ts'
import path from 'node:path'
import { test, launcherGateIntegrationMode } from './helpers/launcher-gates-population.mjs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { eventPaths } from '../../../../plugin/bin/lib/host/launcher-maildir.mjs'
import { acquireJournalWriter, releaseJournalWriter } from '../../../../plugin/bin/lib/host/launcher-reader.mjs'
import { createLaneExitNotices } from '../../../../plugin/bin/lib/lane-exit-notices.mjs'
import { currentPidNamespace, processStartTime } from '../../../../plugin/bin/lib/host/pid-namespace.mjs'
import { launcherGateUnit } from './helpers/launcher-gate-unit.mjs'
import { assertSuiteImportIdentity } from './launcher-gates.node.test-import.mjs'
import { suiteEntrypointUnit } from './launcher-gates-suite-unit.mjs'
import { launcherRoutingUnit } from './launcher-gates-routing.mjs'

const plugin = fileURLToPath(new URL('../../../../plugin/', import.meta.url))
const { artifact, assertState, command, events, gateArgs, gateFixture, runCli } = launcherGateIntegrationMode()
  ? await import('./helpers/launcher-gate-fixtures.mjs') : {}

const unitGateArgs = ['--name', 'probe', '--out-dir', '/fixture/out', '--', 'fixture-command', 'argument']

async function suiteResult(routing, env, status = 0) {
  const unit = suiteEntrypointUnit({ routing, env })
  await unit.loaded.evaluated
  const call = unit.loaded.runSuiteLockCliEntrypoint(['run', '--', 'fixture-command'])
  unit.finish(0, status)
  assert.equal(await call, status)
  assert.equal(Object.hasOwn(unit.children[0].options.env, 'WT_LAUNCHER_AGENT'), false)
  assert.equal(unit.process.listenerCount('SIGTERM'), 0, 'command signal handlers must be cleaned up')
  return { status, ...unit.output }
}

async function enterUnit(unit, identity) {
  if (identity === null) delete unit.process.env.WT_LAUNCHER_AGENT
  else unit.process.env.WT_LAUNCHER_AGENT = identity
  const call = unit.loaded.runSuiteLockCliEntrypoint(['run', '--', 'fixture-command'])
  assert.equal(Object.hasOwn(unit.process.env, 'WT_LAUNCHER_AGENT'), false, 'each entry must clear caller identity')
  assert.equal(Object.hasOwn(unit.children.at(-1).options.env, 'WT_LAUNCHER_AGENT'), false, 'children must omit identity')
  return { call }
}

async function overlapUnit(identities, order, finalIdentity, status = 23) {
  const unit = suiteEntrypointUnit()
  await unit.loaded.evaluated
  const calls = []
  for (const identity of identities) calls.push((await enterUnit(unit, identity)).call)
  for (const index of order) {
    unit.finish(index, status)
    assert.equal(await calls[index], status)
    if (index !== order.at(-1)) assert.equal(Object.hasOwn(unit.process.env, 'WT_LAUNCHER_AGENT'), false,
      'identity must remain absent while another call is active')
  }
  assert.equal(unit.process.env.WT_LAUNCHER_AGENT, finalIdentity, 'last leave must restore the newest caller identity')
  assert.equal(Object.hasOwn(unit.process.env, 'WT_LAUNCHER_AGENT'), finalIdentity !== undefined)
  return unit
}

function failArtifact(suffix) {
  return files => {
    const write = files.writeFileSync
    files.writeFileSync = (file, text) => {
      if (file.endsWith(suffix)) throw Object.assign(new Error(`EISDIR: ${file}`), { code: 'EISDIR' })
      return write(file, text)
    }
  }
}

test('run-gate publishes the final mismatch exit after writing both exit artifacts', () => {
  const result = launcherGateUnit(['--name', 'probe', '--out-dir', '/fixture/out', '--fail-pattern', 'CHILD_ID', '--', 'fixture-command', 'argument'])
  assert.equal(result.status, 1)
  assert.equal(result.completed.length, 1, 'run-gate must publish exactly one completion')
  assert.equal(result.completed[0].completion.emitter, 'wt-run-gate')
  assert.equal(result.completed[0].completion.exit, 1)
  assert.equal(result.completed[0].completion.result, '/fixture/out/probe.final-exit')
  assert.equal(result.files.readFileSync('/fixture/out/probe.exit', 'utf8'), '0\n')
  assert.equal(result.files.readFileSync('/fixture/out/probe.final-exit', 'utf8'), '1\n')
  assert.match(result.files.readFileSync('/fixture/out/probe.log', 'utf8'), /CHILD_ID=none/)
})

test('run-gate without identity keeps its output and exit and creates no completion', () => {
  const routing = launcherRoutingUnit()
  const absent = launcherGateUnit(unitGateArgs, { routing, env: {} })
  assert.match(absent.files.readFileSync('/fixture/out/probe.log', 'utf8'), /STATE=fixture/)
  assert.equal(absent.files.readFileSync('/fixture/out/probe.exit', 'utf8'), '0\n')
  const empty = launcherGateUnit(unitGateArgs, { routing, env: { WT_LAUNCHER_AGENT: '' } })
  assert.deepEqual([empty.status, empty.stdout, empty.stderr], [absent.status, absent.stdout, absent.stderr])
  assert.equal(absent.status, 0)
  assert.deepEqual(routing.events, [])
})

test('run-gate bad usage publishes exit 2 with no stale result', () => {
  const result = launcherGateUnit(['--bad'])
  assert.equal(result.status, 2)
  assert.equal(result.completed.length, 1, 'usage failure must publish')
  assert.equal(result.completed[0].completion.exit, 2)
  assert.equal(result.completed[0].completion.result, undefined)
})

test('run-gate check mode does not publish even on invalid check usage', () => {
  const result = launcherGateUnit(['--check', '/fixture', '--name', 'probe'])
  assert.equal(result.status, 2)
  assert.deepEqual(result.completed, [])
})

test('run-gate post-child write failures publish final failure without claiming stale results', () => {
  const routing = launcherRoutingUnit()
  const result = launcherGateUnit(unitGateArgs, { routing, prepareFiles: failArtifact('probe.exit') })
  assert.equal(result.status, 1)
  assert.equal(routing.events.length, 1)
  assert.match(routing.events[0].line, /exit=1/)
  assert.equal(result.files.readFileSync('/fixture/out/probe.final-exit', 'utf8'), '1\n')
})

for (const name of ['wt-run-gate.mjs', 'wt-suite-lock.mjs']) {
  test(`${name} routing failure preserves command exit and cleanup`, async () => {
    const routing = launcherRoutingUnit({ fail: true })
    const result = name === 'wt-run-gate.mjs'
      ? launcherGateUnit(unitGateArgs, { status: 7, routing }) : await suiteResult(routing, {}, 7)
    assert.equal(result.status, 7)
    assert.equal(result.stderr.trim().split('\n').filter((line) => /launcher-/.test(line)).length, 1, 'one routing diagnostic')
    assert.equal(routing.attempts.length, 3)
    assert.deepEqual(routing.waits, [200, 200])
    if (name === 'wt-run-gate.mjs') {
      assert.equal(result.files.readFileSync('/fixture/out/probe.exit', 'utf8'), '7\n')
      assert.match(result.files.readFileSync('/fixture/out/probe.log', 'utf8'), /STATE=/)
    }
  })
}

test('one-shot completion publishes while the reader journal is locked; same cwd runs stay distinct', (t) => {
  const f = gateFixture(t), options = { stateRoot: f.stateRoot }
  const writer = acquireJournalWriter(eventPaths(f.id, options), options)
  assert.ok(writer)
  try {
    for (let index = 0; index < 2; index++) {
      const result = runCli(f, 'wt-run-gate.mjs', gateArgs(f))
      assertState(f, result)
      assert.equal(result.status, 0)
    }
    assert.equal(events(f).length, 2, 'reader lock must not lose a one-shot completion')
    assert.equal(new Set(events(f).map((event) => event.key)).size, 2)
  } finally { releaseJournalWriter(writer, options) }
})

for (const name of ['wt-run-gate.mjs', 'wt-suite-lock.mjs']) {
  test(`${name} lane context never publishes`, async () => {
    const routing = launcherRoutingUnit(), env = { WT_LAUNCHER_AGENT: 'fixture', WT_SUITE_LOCK_CONTEXT: 'lane' }
    const result = name === 'wt-run-gate.mjs'
      ? launcherGateUnit(unitGateArgs, { routing, env }) : await suiteResult(routing, env)
    assert.equal(result.status, 0)
    assert.deepEqual(routing.events, [])
  })
}

test('suite-lock publishes a child exit 75 and strips nested run-gate identity', (t) => {
  const f = gateFixture(t)
  const nested = runCli(f, 'wt-suite-lock.mjs', ['run', '--', process.execPath, path.join(plugin, 'bin/wt-run-gate.mjs'), ...gateArgs(f, [], 'process.exit(75)')])
  assertState(f, nested)
  assert.equal(nested.status, 75)
  assert.equal(events(f).length, 1, 'nested gate must publish only the outer completion')
  assert.match(events(f)[0].line, /emitter=wt-suite-lock exit=75 .*cmd=/)
  assert.match(artifact(f, 'log'), /CHILD_ID=none/)
})

test('suite-lock replacement never publishes even when refused', async () => {
  const unit = suiteEntrypointUnit()
  await unit.loaded.evaluated
  const exit = await unit.loaded.runSuiteLockCliEntrypoint(['run', '--replace', '999', '--', 'fixture-command'])
  assert.notEqual(exit, 0)
  assert.deepEqual(unit.completed, [])
  assert.deepEqual(unit.children, [])
  assert.equal(unit.process.env.WT_LAUNCHER_AGENT, 'fixture')
})

test('suite-lock actual park yields do not publish completions', (t) => {
  const f = gateFixture(t)
  assertState(f, runCli(f, 'wt-suite-lock.mjs', ['run', '--', ...command()], { WT_LAUNCHER_AGENT: undefined }))
  const flags = (name) => {
    const directory = path.join(f.root, name)
    mkdirSync(directory, { mode: 0o700 })
    writeFileSync(path.join(directory, 'key'), `synthetic-park-key-at-least-thirty-two-bytes-${name}`, { mode: 0o600 })
    return ['--park-dir', directory, '--park-s', '60', '--park-owner-pid', String(process.pid)]
  }
  const first = runCli(f, 'wt-suite-lock.mjs', ['run', ...flags('park-a'), '--priority', 'P1', '--', ...command(
    'await import("node:fs").then(fs=>fs.writeFileSync(process.env.WT_SUITE_LOCK_PARK_REQUEST,"synthetic park"));process.exit(17)')], { WT_SUITE_LOCK: '1' })
  assertState(f, first)
  assert.equal(first.status, 17, first.stderr)
  assert.match(readFileSync(path.join(f.root, 'park-a/outcome'), 'utf8'), /^parked /)
  const queue = path.join(f.root, 'queue/queue.d')
  const parkedName = readdirSync(queue).find((name) => name.endsWith('.parked'))
  const parkedFile = path.join(queue, parkedName)
  const parked = JSON.parse(readFileSync(parkedFile, 'utf8'))
  parked.record.pid = process.pid
  parked.record.startTime = processStartTime(process.pid)
  parked.record.pidNamespace = currentPidNamespace()
  writeFileSync(parkedFile, JSON.stringify(parked))
  const yielded = runCli(f, 'wt-suite-lock.mjs', ['run', ...flags('park-b'), '--priority', 'P1', '--yield-to-parked', '--', ...command()], { WT_SUITE_LOCK: '1' })
  assert.equal(yielded.status, 75, JSON.stringify({ stderr: yielded.stderr, stdout: yielded.stdout,
    first: readFileSync(path.join(f.root, 'park-a/outcome'), 'utf8'), second: readFileSync(path.join(f.root, 'park-b/outcome'), 'utf8') }))
  assert.match(readFileSync(path.join(f.root, 'park-b/outcome'), 'utf8'), /^parked .* yield\n$/)
  assert.deepEqual(events(f), [], 'actual parked outcome must suppress publication')
})

test('missing owner session is explicit and the CLI waiter still receives the event', (t) => {
  const f = gateFixture(t), result = runCli(f, 'wt-run-gate.mjs', gateArgs(f), { CLAUDE_CODE_SESSION_ID: undefined })
  assertState(f, result)
  assert.equal(events(f).length, 1, 'ownerless completion must be retained')
  assert.match(events(f)[0].line, /owner-session=none/)
  const waiter = runCli(f, 'wt-lane-wait.mjs', ['--launcher-agent', f.id, '--poll', '0.01', '--timeout', '1'])
  assert.equal(waiter.status, 0, waiter.stderr)
  assert.match(waiter.stdout, /GATE finished/)
  assert.deepEqual(events(f), [])
})

test('completed launcher gate events fall back to main through the existing orphan sweep', (t) => {
  const f = gateFixture(t), result = runCli(f, 'wt-run-gate.mjs', gateArgs(f))
  assertState(f, result)
  const livenessDir = path.join(f.root, 'liveness'), lines = []
  mkdirSync(livenessDir)
  writeFileSync(path.join(livenessDir, `${f.id}.json`), JSON.stringify({ agentId: f.id, complete: true }))
  const scan = createLaneExitNotices({ stateRoot: f.stateRoot, livenessDir, sessionId: 'fake_session', stdout: appendTo(lines) })
  scan(); scan()
  assert.equal(lines.filter((line) => line.startsWith('GATE finished')).length, 1, 'main receives one orphan completion')
  assert.ok(lines.some((line) => line.includes(`orphaned-launcher=${f.id}`)))
})

test('run-gate routing artifact failure preserves exit 7 and both command artifacts', () => {
  const routing = launcherRoutingUnit()
  const result = launcherGateUnit(unitGateArgs, { status: 7, routing, prepareFiles: failArtifact('probe.final-exit') })
  assert.equal(result.status, 7, 'routing-only artifact failure must preserve child exit 7')
  assert.equal(result.files.readFileSync('/fixture/out/probe.exit', 'utf8'), '7\n')
  assert.match(result.files.readFileSync('/fixture/out/probe.log', 'utf8'), /CHILD_ID=none/)
  assert.match(result.stderr, /wt-run-gate: .*EISDIR.*probe\.final-exit/)
  assert.equal(routing.events.length, 1)
  assert.match(routing.events[0].line, /exit=7 .*result=none/)
})

test('run-gate fail-pattern value --check still publishes one completion', () => {
  const result = launcherGateUnit(['--name', 'probe', '--out-dir', '/fixture/out', '--fail-pattern', '--check', '--', 'fixture-command', 'argument'])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.completed.length, 1, 'a --check option value must not suppress completion')
  assert.equal(result.completed[0].completion.emitter, 'wt-run-gate')
  assert.equal(result.completed[0].completion.exit, 0)
})

test('run-gate metadata git children never inherit the launcher identity', () => {
  const result = launcherGateUnit(['--name', 'probe', '--out-dir', '/fixture/out', '--', 'fixture-command', 'argument'], { repository: true })
  assert.equal(result.status, 0, result.stderr)
  const calls = result.calls.filter(call => call.command === 'git')
  assert.ok(calls.length >= 2, 'metadata must invoke git for the repository probe and HEAD')
  assert.ok(calls.every(call => !Object.hasOwn(call.env, 'WT_LAUNCHER_AGENT')), 'metadata git children must see an unset launcher identity')
  assert.equal(result.completed.length, 1, 'captured identity must still route completion')
  assert.equal(result.completed[0].env.WT_LAUNCHER_AGENT, 'fixture')
  assert.match(result.stdout, /tree=fixture-branch@abc1234/)
})

function runSuiteEntrypoint(f, body, before = '') {
  const url = pathToFileURL(path.join(plugin, 'bin/wt-suite-lock.mjs')).href
  return spawnSync(process.execPath, ['--input-type=module', '-e', `${before}const m=await import(${JSON.stringify(url)});${body}`], {
    cwd: f.root, env: { ...f.env }, encoding: 'utf8', timeout: 15_000,
  })
}

test('suite-lock import preserves the caller launcher identity', async () => {
  await assertSuiteImportIdentity()
})

test('suite-lock repeated entrypoint calls publish distinct completion keys', async () => {
  const unit = suiteEntrypointUnit()
  await unit.loaded.evaluated
  for (let index = 0; index < 2; index++) {
    const call = unit.loaded.runSuiteLockCliEntrypoint(['run', '--', 'fixture-command'])
    unit.finish(index)
    assert.equal(await call, 0)
  }
  assert.equal(unit.completed.length, 2, 'each entrypoint call must publish its own completion')
  assert.equal(new Set(unit.completed.map(({ completion }) => completion.nonce)).size, 2, 'entrypoint completion keys must be distinct')
})

test('suite-lock entrypoint captures a late identity and restores it after completion', async () => {
  const unit = suiteEntrypointUnit({ env: { WT_LAUNCHER_AGENT: undefined } })
  await unit.loaded.evaluated
  unit.process.env.WT_LAUNCHER_AGENT = 'late'
  const call = unit.loaded.runSuiteLockCliEntrypoint(['run', '--', 'fixture-command'])
  assert.equal(Object.hasOwn(unit.children[0].options.env, 'WT_LAUNCHER_AGENT'), false)
  unit.finish(0)
  assert.equal(await call, 0)
  assert.equal(unit.process.env.WT_LAUNCHER_AGENT, 'late', 'entrypoint must restore the late caller identity')
  assert.equal(unit.completed.length, 1, 'late caller identity must receive one completion')
  assert.equal(unit.completed[0].env.WT_LAUNCHER_AGENT, 'late')
})

test('suite-lock entrypoint restores identity or absence even when it throws', async () => {
  const unit = suiteEntrypointUnit()
  await unit.loaded.evaluated
  for (const identity of ['fixture', undefined]) {
    if (identity === undefined) delete unit.process.env.WT_LAUNCHER_AGENT
    else unit.process.env.WT_LAUNCHER_AGENT = identity
    const sentinel = new Error('synthetic failure while reporting')
    const failure = Object.defineProperty(new Error('synthetic CLI failure'), 'code', { get() { throw sentinel } })
    const argv = { [Symbol.iterator]() { throw failure } }
    await assert.rejects(() => unit.loaded.runSuiteLockCliEntrypoint(argv), error => error === sentinel)
    assert.equal(unit.process.env.WT_LAUNCHER_AGENT, identity, 'throwing entrypoint must restore caller identity or absence')
    assert.equal(Object.hasOwn(unit.process.env, 'WT_LAUNCHER_AGENT'), identity !== undefined)
  }
  assert.deepEqual(unit.completed, [])
})

test('suite-lock entrypoint clears identity during execution and restores an empty value', async () => {
  const unit = suiteEntrypointUnit({ env: { WT_LAUNCHER_AGENT: '' } })
  await unit.loaded.evaluated
  let cleared = false
  const argv = ['bad']
  argv[Symbol.iterator] = function* () { cleared = !Object.hasOwn(unit.process.env, 'WT_LAUNCHER_AGENT'); yield 'bad' }
  assert.equal(await unit.loaded.runSuiteLockCliEntrypoint(argv), 2)
  assert.equal(cleared, true, 'entrypoint must clear identity during execution')
  assert.equal(unit.process.env.WT_LAUNCHER_AGENT, '', 'entrypoint must restore an empty caller identity')
  assert.deepEqual(unit.completed, [])
})

test('reservation watchdog spawn explicitly strips identity without mutating its parent', () => {
  const fs = memoryFiles(() => 1000), f = { root: '/fixture', id: 'fixture', env: { WT_LAUNCHER_AGENT: 'fixture' } }, root = '/fixture/queue'
  fs.mkdirSync(root, { recursive: true })
  fs.writeFileSync(path.join(root, 'reservations.json'), JSON.stringify({ version: 1, generation: 'synthetic', holders: [], createdAt: 1000 }))
  const url = pathToFileURL(path.join(plugin, 'bin/lib/host/suite-lock-reservations.mjs')).href
  let captured
  const runtime = { env: { ...f.env, WT_SUITE_LOCK_DIR: root, WT_SUITE_LOCK_BROKER: '', WT_SUITE_LEASE: 'synthetic-parent-lease' }, pid: 41, execPath: '/fixture/node',
    platform: 'linux', getuid: () => 1000, cwd: () => f.root, stderr: { on() {}, write() {} } }
  const cp = { spawn(exe, args, options) { captured = { exe, args, env: options.env }; return { pid: 41, on() {}, unref() {} } } }
  const loaded = moduleSandbox({ 'node:fs': fs, 'node:child_process': cp, '../artifact-server.mjs': {} },
    { process: runtime, Date: class extends Date { static now() { return 1000 } } }).load(fileURLToPath(url))
  loaded.maintainReservationWatchdog({ root })
  const parent = runtime.env.WT_LAUNCHER_AGENT
  assert.equal(captured.exe, '/fixture/node')
  assert.match(captured.args[0], /suite-lock-watchdog\.mjs$/)
  assert.equal(Object.hasOwn(captured.env, 'WT_LAUNCHER_AGENT'), false, 'watchdog environment must omit the launcher identity')
  assert.equal(captured.env.WT_SUITE_LEASE, '')
  assert.equal(captured.env.WT_SUITE_LOCK_DIR, root)
  assert.equal(captured.env.WT_SUITE_LOCK_BROKER, '')
  assert.equal(parent, f.id, 'watchdog spawn must preserve its parent identity')
})

test('run-gate check without a value exits 2 without publishing', () => {
  const result = launcherGateUnit(['--check'])
  assert.equal(result.status, 2, result.stderr)
  assert.deepEqual(result.completed, [], 'missing check value must not publish a completion')
})

for (const withIdentity of [true, false]) {
  for (const order of [[0, 1], [1, 0]]) {
    test(`suite-lock overlapping entrypoint calls restore ${withIdentity ? 'identity' : 'absence'} in finish order ${order}`, async () => {
      const identity = withIdentity ? 'fixture' : undefined
      const unit = await overlapUnit([identity ?? null, null], order, identity, 0)
      assert.equal(unit.children.length, 2, 'both overlapping children must omit identity')
      const completed = unit.completed
      assert.equal(completed.length, withIdentity ? 2 : 0, 'both overlapping calls must publish to the original caller only')
      assert.equal(new Set(completed.map(({ completion }) => completion.nonce)).size, completed.length, 'overlapping completion keys must be distinct')
      for (const event of completed) {
        assert.equal(event.completion.emitter, 'wt-suite-lock')
        assert.equal(event.completion.exit, 0)
        assert.equal(event.env.WT_LAUNCHER_AGENT, identity)
      }
    })
  }
}

function overlapHandshake() {
  const helper = new URL('../../../test-support/file-event.mjs', import.meta.url).href
  return `const assert=await import('node:assert/strict'),fs=await import('node:fs');
    const {fileEvent}=await import(${JSON.stringify(helper)});
    async function ready(file,call){
      const waiting=fileEvent('.',()=>fs.existsSync(file),{description:file});
      try {await Promise.race([waiting.promise,Promise.resolve(call).then(code=>{
        if(!fs.existsSync(file))throw new Error('child exited before ready: '+code)
      })])}finally{waiting.close()}
    }`
}

function overlapCommand(index, parked) {
  const helper = new URL('../../../test-support/file-event.mjs', import.meta.url).href
  return command(`const fs=await import('node:fs'),release='release-${index}';
    const {fileEvent}=await import(${JSON.stringify(helper)});
    const waiting=fileEvent('.',()=>fs.existsSync(release),{description:release});
    fs.writeFileSync(release+'.ready','');await waiting.promise.finally(waiting.close);
    ${parked ? 'fs.writeFileSync(process.env.WT_SUITE_LOCK_PARK_REQUEST,"synthetic park");' : ''}
    process.exit(${parked ? 17 : 23});`)
}

function isolatedOverlapArgs(f, index, parked) {
  const flags = []
  if (parked) {
    const directory = path.join(f.root, `park-${index}`)
    mkdirSync(directory, { mode: 0o700 })
    writeFileSync(path.join(directory, 'key'), 'synthetic-park-key-at-least-thirty-two-bytes', { mode: 0o600 })
    flags.push('--park-dir', directory, '--park-s', '60', '--park-owner-pid', String(process.pid))
  }
  return ['run', ...flags, '--', ...overlapCommand(index, parked)]
}

function controlledOverlapBody(f, args, identities, order, finalIdentity) {
  return `${overlapHandshake()}
    const args=${JSON.stringify(args)},identities=${JSON.stringify(identities)},order=${JSON.stringify(order)},calls=[];
    try {
      for(let index=0;index<args.length;index++){
        if(identities[index]===null)delete process.env.WT_LAUNCHER_AGENT;
        else process.env.WT_LAUNCHER_AGENT=identities[index];
        process.env.WT_SUITE_LOCK_DIR=${JSON.stringify(f.root)}+'/queue-'+index;
        calls.push(m.runSuiteLockCliEntrypoint(args[index]));await ready('release-'+index+'.ready',calls[index]);
        assert.equal(Object.hasOwn(process.env,'WT_LAUNCHER_AGENT'),false,'each entry must clear caller identity');
      }
      for(const index of order){
        fs.writeFileSync('release-'+index,'');const exit=await calls[index];
        assert.equal(exit,args[index].includes('--park-dir')?17:23);
        if(index!==order.at(-1))assert.equal(Object.hasOwn(process.env,'WT_LAUNCHER_AGENT'),false,'identity must remain absent while another call is active');
      }
      assert.equal(process.env.WT_LAUNCHER_AGENT,${JSON.stringify(finalIdentity) ?? 'undefined'},'last leave must restore the newest caller identity');
    } finally {
      for(let index=0;index<args.length;index++)fs.writeFileSync('release-'+index,'');
      await Promise.allSettled(calls);
    }`
}

for (const parked of [0, 1]) {
  test(`suite-lock overlapping park state belongs to call ${parked}`, (t) => {
    const f = gateFixture(t), args = [0, 1].map((index) => isolatedOverlapArgs(f, index, index === parked))
    f.env.WT_SUITE_LOCK = '1'
    const result = runSuiteEntrypoint(f, controlledOverlapBody(f, args, [f.id, null], [parked, 1 - parked], f.id))
    assert.equal(result.status, 0, result.stderr)
    assert.match(readFileSync(path.join(f.root, `park-${parked}/outcome`), 'utf8'), /^parked /)
    assert.equal(result.stdout.match(/CHILD_ID=none/g)?.length, 2)
    const completed = events(f)
    assert.equal(completed.length, 1, 'only the non-parked overlapping call must publish')
    assert.match(completed[0].line, /emitter=wt-suite-lock exit=23 /, 'completion must carry the non-parked call exit')
  })
}

for (const initialIdentity of [true, false]) {
  for (const order of [[0, 1], [1, 0]]) {
    test(`suite-lock overlapping distinct identities with initial ${initialIdentity} in finish order ${order}`, async () => {
      const unit = await overlapUnit([initialIdentity ? 'fixture' : null, 'second'], order, 'second')
      assert.equal(unit.children.length, 2, 'both children must omit their caller identities')
      assert.equal(unit.completed.filter(event => event.env.WT_LAUNCHER_AGENT === 'fixture').length,
        initialIdentity ? 1 : 0, 'first completion must use its own identity or absence')
      const completed = unit.completed.filter(event => event.env.WT_LAUNCHER_AGENT === 'second')
      assert.equal(completed.length, 1, 'second completion must use the newly supplied identity')
      assert.equal(completed[0].completion.emitter, 'wt-suite-lock')
      assert.equal(completed[0].completion.exit, 23)
    })
  }
}

test('suite-lock overlapping entry inherits the innermost active identity', async () => {
  const unit = await overlapUnit(['fixture', 'second', null], [1, 0, 2], 'second')
  assert.equal(unit.children.length, 3)
  assert.equal(unit.completed.filter(event => event.env.WT_LAUNCHER_AGENT === 'fixture').length, 1)
  assert.equal(unit.completed.filter(event => event.env.WT_LAUNCHER_AGENT === 'second').length, 2,
    'inherited completion must route to the innermost identity')
})

test('suite-lock entry inherits the active identity, not a newer one whose call has left', async () => {
  const unit = suiteEntrypointUnit()
  await unit.loaded.evaluated
  const outer = (await enterUnit(unit, 'fixture')).call
  const inner = (await enterUnit(unit, 'second')).call
  unit.finish(1, 23)
  assert.equal(await inner, 23)
  const inherited = (await enterUnit(unit, null)).call
  unit.finish(0, 23)
  assert.equal(await outer, 23)
  unit.finish(2, 23)
  assert.equal(await inherited, 23)
  assert.equal(unit.process.env.WT_LAUNCHER_AGENT, 'second', 'last leave must restore the newest caller identity')
  assert.equal(unit.children.length, 3)
  assert.equal(unit.completed.filter(event => event.env.WT_LAUNCHER_AGENT === 'second').length, 1,
    'only the call that supplied the newer identity routes there')
  assert.equal(unit.completed.filter(event => event.env.WT_LAUNCHER_AGENT === 'fixture').length, 2,
    'an entry with no identity must inherit the still-active outer identity')
})
