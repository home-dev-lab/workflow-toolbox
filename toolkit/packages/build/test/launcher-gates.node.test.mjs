import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { artifact, assertState, command, events, gateArgs, gateFixture, plugin, runCli } from './helpers/launcher-gate-fixtures.mjs'
import { eventPaths } from '../../../../plugin/bin/lib/host/launcher-maildir.mjs'
import { acquireJournalWriter, releaseJournalWriter } from '../../../../plugin/bin/lib/host/launcher-reader.mjs'
import { createLaneExitNotices } from '../../../../plugin/bin/lib/lane-exit-notices.mjs'
import { currentPidNamespace, processStartTime } from '../../../../plugin/bin/lib/host/pid-namespace.mjs'

test('run-gate publishes the final mismatch exit after writing both exit artifacts', (t) => {
  const f = gateFixture(t), result = runCli(f, 'wt-run-gate.mjs', gateArgs(f, ['--fail-pattern', 'CHILD_ID']))
  assertState(f, result)
  assert.equal(result.status, 1)
  assert.equal(events(f).length, 1, 'run-gate must publish exactly one completion')
  assert.match(events(f)[0].line, /emitter=wt-run-gate exit=1/)
  assert.match(events(f)[0].line, /result=.*probe\.final-exit/)
  assert.equal(artifact(f, 'exit'), '0\n')
  assert.equal(artifact(f, 'final-exit'), '1\n')
  assert.match(artifact(f, 'log'), /CHILD_ID=none/)
})

test('run-gate without identity keeps its output and exit and creates no completion', (t) => {
  const f = gateFixture(t), args = gateArgs(f)
  const absent = runCli(f, 'wt-run-gate.mjs', args, { WT_LAUNCHER_AGENT: undefined })
  assertState(f, absent)
  const empty = runCli(f, 'wt-run-gate.mjs', args, { WT_LAUNCHER_AGENT: '' })
  assert.deepEqual([empty.status, empty.stdout, empty.stderr], [absent.status, absent.stdout, absent.stderr])
  assert.equal(absent.status, 0)
  assert.deepEqual(events(f), [])
})

test('run-gate bad usage publishes exit 2 with no stale result', (t) => {
  const f = gateFixture(t)
  assertState(f, runCli(f, 'wt-suite-lock.mjs', ['run', '--', ...command()], { WT_LAUNCHER_AGENT: undefined }))
  const result = runCli(f, 'wt-run-gate.mjs', ['--bad'])
  assert.equal(result.status, 2)
  assert.equal(events(f).length, 1, 'usage failure must publish')
  assert.match(events(f)[0].line, /exit=2 .*result=none/)
})

test('run-gate check mode does not publish even on invalid check usage', (t) => {
  const f = gateFixture(t)
  assertState(f, runCli(f, 'wt-suite-lock.mjs', ['run', '--', ...command()], { WT_LAUNCHER_AGENT: undefined }))
  const result = runCli(f, 'wt-run-gate.mjs', ['--check', f.root, '--name', 'probe'])
  assert.equal(result.status, 2)
  assert.deepEqual(events(f), [])
})

test('run-gate post-child write failures publish final failure without claiming stale results', (t) => {
  const f = gateFixture(t)
  assertState(f, runCli(f, 'wt-suite-lock.mjs', ['run', '--', ...command()], { WT_LAUNCHER_AGENT: undefined }))
  mkdirSync(path.join(f.root, 'probe.exit'))
  const result = runCli(f, 'wt-run-gate.mjs', gateArgs(f))
  assert.equal(result.status, 1)
  assert.equal(events(f).length, 1)
  assert.match(events(f)[0].line, /exit=1/)
  assert.equal(artifact(f, 'final-exit'), '1\n')
})

for (const name of ['wt-run-gate.mjs', 'wt-suite-lock.mjs']) {
  test(`${name} routing failure preserves command exit and cleanup`, (t) => {
    const f = gateFixture(t)
    writeFileSync(path.join(path.dirname(f.stateRoot), 'wt-launcher-events'), 'not a directory')
    const args = name === 'wt-run-gate.mjs' ? gateArgs(f, [], 'process.exit(7)') : ['run', '--', ...command('process.exit(7)')]
    const result = runCli(f, name, args)
    assertState(f, result)
    assert.equal(result.status, 7)
    assert.equal(result.stderr.trim().split('\n').filter((line) => /launcher-/.test(line)).length, 1, 'one routing diagnostic')
    if (name === 'wt-run-gate.mjs') { assert.equal(artifact(f, 'exit'), '7\n'); assert.match(artifact(f, 'log'), /STATE=/) }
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
  test(`${name} lane context never publishes`, (t) => {
    const f = gateFixture(t), args = name === 'wt-run-gate.mjs' ? gateArgs(f) : ['run', '--', ...command()]
    const result = runCli(f, name, args, { WT_SUITE_LOCK_CONTEXT: 'lane' })
    assertState(f, result)
    assert.equal(result.status, 0)
    assert.deepEqual(events(f), [])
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

test('suite-lock replacement never publishes even when refused', (t) => {
  const f = gateFixture(t)
  assertState(f, runCli(f, 'wt-suite-lock.mjs', ['run', '--', ...command()], { WT_LAUNCHER_AGENT: undefined }))
  const result = runCli(f, 'wt-suite-lock.mjs', ['run', '--replace', '999', '--', ...command()])
  assert.notEqual(result.status, 0)
  assert.deepEqual(events(f), [])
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
  const parkedFile = path.join(queue, readdirSync(queue).find((name) => name.endsWith('.parked')))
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
  const scan = createLaneExitNotices({ stateRoot: f.stateRoot, livenessDir, sessionId: 'fake_session', stdout: (line) => lines.push(line) })
  scan(); scan()
  assert.equal(lines.filter((line) => line.startsWith('GATE finished')).length, 1, 'main receives one orphan completion')
  assert.ok(lines.some((line) => line.includes(`orphaned-launcher=${f.id}`)))
})
