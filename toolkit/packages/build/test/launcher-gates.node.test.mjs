import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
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

test('run-gate routing artifact failure preserves exit 7 and both command artifacts', (t) => {
  const f = gateFixture(t)
  mkdirSync(path.join(f.root, 'probe.final-exit'))
  const result = runCli(f, 'wt-run-gate.mjs', gateArgs(f, [], 'process.exit(7)'))
  assert.equal(result.status, 7, 'routing-only artifact failure must preserve child exit 7')
  assert.equal(artifact(f, 'exit'), '7\n')
  assert.match(artifact(f, 'log'), /CHILD_ID=none/)
  assertState(f, result)
  assert.match(result.stderr, /wt-run-gate: .*EISDIR.*probe\.final-exit/)
  assert.equal(events(f).length, 1)
  assert.match(events(f)[0].line, /exit=7 .*result=none/)
})

test('run-gate fail-pattern value --check still publishes one completion', (t) => {
  const f = gateFixture(t)
  const result = runCli(f, 'wt-run-gate.mjs', gateArgs(f, ['--fail-pattern', '--check']))
  assert.equal(result.status, 0, result.stderr)
  assert.equal(events(f).length, 1, 'a --check option value must not suppress completion')
  assert.match(events(f)[0].line, /emitter=wt-run-gate exit=0/)
})

test('run-gate metadata git children never inherit the launcher identity', (t) => {
  const f = gateFixture(t), bin = path.join(f.root, 'bin'), seen = path.join(f.root, 'git-env')
  const lookup = spawnSync('which', ['git'], { env: { PATH: process.env.PATH }, encoding: 'utf8' })
  assert.equal(lookup.status, 0, lookup.stderr)
  const git = lookup.stdout.trim()
  assert.ok(path.isAbsolute(git), 'real git must resolve to an absolute path')
  const initialized = spawnSync(git, ['init', '--quiet', f.root], { env: { ...f.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(f.root, 'no-config') }, encoding: 'utf8' })
  assert.equal(initialized.status, 0, initialized.stderr)
  mkdirSync(bin)
  writeFileSync(path.join(bin, 'git'), `#!${process.execPath}\nimport('node:fs').then(fs=>{
    fs.appendFileSync(${JSON.stringify(seen)},(process.env.WT_LAUNCHER_AGENT??'unset')+'\\n');
    const cp=require('node:child_process');const r=cp.spawnSync(${JSON.stringify(git)},process.argv.slice(2),{stdio:'inherit'});process.exit(r.status??1);
  });\n`, { mode: 0o700 })
  const result = runCli(f, 'wt-run-gate.mjs', gateArgs(f), { PATH: `${bin}${path.delimiter}${f.env.PATH}` })
  assert.equal(result.status, 0, result.stderr)
  const values = readFileSync(seen, 'utf8').trim().split('\n')
  assert.ok(values.length >= 2, 'metadata must invoke git for the repository probe and HEAD')
  assert.ok(values.every((value) => value === 'unset'), 'metadata git children must see an unset launcher identity')
  assert.equal(events(f).length, 1, 'captured identity must still route completion')
})

function runSuiteEntrypoint(f, body, before = '') {
  const url = pathToFileURL(path.join(plugin, 'bin/wt-suite-lock.mjs')).href
  return spawnSync(process.execPath, ['--input-type=module', '-e', `${before}const m=await import(${JSON.stringify(url)});${body}`], {
    cwd: f.root, env: { ...f.env }, encoding: 'utf8', timeout: 15_000,
  })
}

test('suite-lock import preserves the caller launcher identity', (t) => {
  const f = gateFixture(t)
  const result = runSuiteEntrypoint(f, `
    const assert=await import('node:assert/strict');
    assert.equal(process.env.WT_LAUNCHER_AGENT,${JSON.stringify(f.id)},'import must preserve the caller launcher identity');`)
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(events(f), [])
})

test('suite-lock repeated entrypoint calls publish distinct completion keys', (t) => {
  const f = gateFixture(t)
  const result = runSuiteEntrypoint(f, `
    Date.now=()=>42;
    const args=${JSON.stringify(['run', '--', ...command()])};
    for(let i=0;i<2;i++) { const exit=await m.runSuiteLockCliEntrypoint(args);if(exit)process.exit(exit); }`)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(events(f).length, 2, 'each entrypoint call must publish its own completion')
  assert.equal(new Set(events(f).map((event) => event.key)).size, 2, 'entrypoint completion keys must be distinct')
})

test('suite-lock entrypoint captures a late identity and restores it after completion', (t) => {
  const f = gateFixture(t)
  const result = runSuiteEntrypoint(f, `
    const assert=await import('node:assert/strict');
    const previous=process.env.WT_LAUNCHER_AGENT;
    try {
      process.env.WT_LAUNCHER_AGENT=${JSON.stringify(f.id)};
      const exit=await m.runSuiteLockCliEntrypoint(${JSON.stringify(['run', '--', ...command()])});
      assert.equal(exit,0);
      assert.equal(process.env.WT_LAUNCHER_AGENT,${JSON.stringify(f.id)},'entrypoint must restore the late caller identity');
    } finally {
      if(previous===undefined)delete process.env.WT_LAUNCHER_AGENT;else process.env.WT_LAUNCHER_AGENT=previous;
    }`, 'delete process.env.WT_LAUNCHER_AGENT;')
  assert.equal(result.status, 0, result.stderr)
  assertState(f, result)
  assert.match(result.stdout, /CHILD_ID=none/)
  assert.equal(events(f).length, 1, 'late caller identity must receive one completion')
})

test('suite-lock entrypoint restores identity or absence even when it throws', (t) => {
  const f = gateFixture(t)
  const result = runSuiteEntrypoint(f, `
    const assert=await import('node:assert/strict');
    const previous=process.env.WT_LAUNCHER_AGENT;
    try {
      for(const identity of [${JSON.stringify(f.id)},undefined]) {
        if(identity===undefined)delete process.env.WT_LAUNCHER_AGENT;else process.env.WT_LAUNCHER_AGENT=identity;
        const sentinel=new Error('synthetic failure while reporting');
        const failure=Object.defineProperty(new Error('synthetic CLI failure'),'code',{get(){throw sentinel}});
        const argv={[Symbol.iterator](){throw failure}};
        await assert.rejects(()=>m.runSuiteLockCliEntrypoint(argv),error=>error===sentinel);
        assert.equal(process.env.WT_LAUNCHER_AGENT,identity,'throwing entrypoint must restore caller identity or absence');
        assert.equal(Object.hasOwn(process.env,'WT_LAUNCHER_AGENT'),identity!==undefined);
      }
    } finally {
      if(previous===undefined)delete process.env.WT_LAUNCHER_AGENT;else process.env.WT_LAUNCHER_AGENT=previous;
    }`)
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(events(f), [])
})

test('suite-lock entrypoint clears identity during execution and restores an empty value', (t) => {
  const f = gateFixture(t)
  const result = runSuiteEntrypoint(f, `
    const assert=await import('node:assert/strict');
    const previous=process.env.WT_LAUNCHER_AGENT;
    try {
      process.env.WT_LAUNCHER_AGENT='';
      let cleared=false;
      const argv=['bad'];
      argv[Symbol.iterator]=function*(){cleared=!Object.hasOwn(process.env,'WT_LAUNCHER_AGENT');yield 'bad'};
      assert.equal(await m.runSuiteLockCliEntrypoint(argv),2);
      assert.equal(cleared,true,'entrypoint must clear identity during execution');
      assert.equal(process.env.WT_LAUNCHER_AGENT,'','entrypoint must restore an empty caller identity');
    } finally {
      if(previous===undefined)delete process.env.WT_LAUNCHER_AGENT;else process.env.WT_LAUNCHER_AGENT=previous;
    }`)
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(events(f), [])
})

test('reservation watchdog spawn explicitly strips identity without mutating its parent', (t) => {
  const f = gateFixture(t), root = path.join(f.root, 'queue')
  mkdirSync(root)
  writeFileSync(path.join(root, 'reservations.json'), JSON.stringify({ version: 1, generation: 'synthetic', holders: [], createdAt: Date.now() }))
  const url = pathToFileURL(path.join(plugin, 'bin/lib/host/suite-lock-reservations.mjs')).href
  const body = `const cp=await import('node:child_process'),{syncBuiltinESMExports}=await import('node:module');
    const original=cp.default.spawn;let captured;
    try {
      cp.default.spawn=(exe,args,options)=>{captured={exe,args,env:options.env};return {pid:process.pid,on(){},unref(){}}};
      syncBuiltinESMExports();
      const m=await import(${JSON.stringify(url)});
      m.maintainReservationWatchdog({root:${JSON.stringify(root)}});
      console.log(JSON.stringify({captured,parent:process.env.WT_LAUNCHER_AGENT}));
    } finally {cp.default.spawn=original;syncBuiltinESMExports()}`
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', body], { cwd: f.root, env: { ...f.env, WT_SUITE_LEASE: 'synthetic-parent-lease' }, encoding: 'utf8', timeout: 15_000 })
  assert.equal(result.status, 0, result.stderr)
  const { captured, parent } = JSON.parse(result.stdout)
  assert.match(captured.args[0], /suite-lock-watchdog\.mjs$/)
  assert.equal(Object.hasOwn(captured.env, 'WT_LAUNCHER_AGENT'), false, 'watchdog environment must omit the launcher identity')
  assert.equal(captured.env.WT_SUITE_LEASE, '')
  assert.equal(captured.env.WT_SUITE_LOCK_DIR, root)
  assert.equal(captured.env.WT_SUITE_LOCK_BROKER, '')
  assert.equal(parent, f.id, 'watchdog spawn must preserve its parent identity')
})

test('run-gate check without a value exits 2 without publishing', (t) => {
  const f = gateFixture(t)
  const result = runCli(f, 'wt-run-gate.mjs', ['--check'])
  assert.equal(result.status, 2, result.stderr)
  assert.deepEqual(events(f), [], 'missing check value must not publish a completion')
})

function overlappingEntrypointBody(identity, order) {
  const child = `const fs=await import('node:fs');const release=process.argv[1];
    const watcher=fs.watch('.',()=>{if(fs.existsSync(release)){watcher.close();process.exit(0)}});
    fs.writeFileSync(release+'.ready','');`
  const args = [0, 1].map((index) => ['run', '--', ...command(child), `release-${index}`])
  return `const assert=await import('node:assert/strict'),fs=await import('node:fs');
    const previous=process.env.WT_LAUNCHER_AGENT,identity=${JSON.stringify(identity) ?? 'undefined'};
    const args=${JSON.stringify(args)},order=${JSON.stringify(order)};let calls=[];
    function ready(file,call){return new Promise((resolve,reject)=>{
      const watcher=fs.watch('.',check);
      function check(){if(fs.existsSync(file)){watcher.close();resolve()}}check();
      Promise.resolve(call).then((code)=>{watcher.close();
        if(fs.existsSync(file))resolve();else reject(new Error('child exited before ready: '+code))},
      (error)=>{watcher.close();reject(error)});
    })}
    try {
      if(identity===undefined)delete process.env.WT_LAUNCHER_AGENT;else process.env.WT_LAUNCHER_AGENT=identity;
      calls=args.map(argv=>m.runSuiteLockCliEntrypoint(argv));
      await Promise.all([0,1].map(index=>ready('release-'+index+'.ready',calls[index])));
      assert.equal(Object.hasOwn(process.env,'WT_LAUNCHER_AGENT'),false,'overlapping calls must keep identity cleared');
      fs.writeFileSync('release-'+order[0],'');assert.equal(await calls[order[0]],0);
      assert.equal(Object.hasOwn(process.env,'WT_LAUNCHER_AGENT'),false,'identity must stay cleared until the last overlapping call exits');
      fs.writeFileSync('release-'+order[1],'');assert.equal(await calls[order[1]],0);
      assert.equal(process.env.WT_LAUNCHER_AGENT,identity,'overlapping calls must restore the original caller identity or absence');
      assert.equal(Object.hasOwn(process.env,'WT_LAUNCHER_AGENT'),identity!==undefined);
    } finally {
      for(const index of [0,1])fs.writeFileSync('release-'+index,'');await Promise.allSettled(calls);
      if(previous===undefined)delete process.env.WT_LAUNCHER_AGENT;else process.env.WT_LAUNCHER_AGENT=previous;
    }`
}

for (const withIdentity of [true, false]) {
  for (const order of [[0, 1], [1, 0]]) {
    test(`suite-lock overlapping entrypoint calls restore ${withIdentity ? 'identity' : 'absence'} in finish order ${order}`, (t) => {
      const f = gateFixture(t), identity = withIdentity ? f.id : undefined
      const result = runSuiteEntrypoint(f, overlappingEntrypointBody(identity, order))
      assert.equal(result.status, 0, result.stderr)
      assertState(f, result)
      assert.equal(result.stdout.match(/CHILD_ID=none/g)?.length, 2, 'both overlapping children must omit identity')
      const completed = events(f)
      assert.equal(completed.length, withIdentity ? 2 : 0, 'both overlapping calls must publish to the original caller only')
      assert.equal(new Set(completed.map((event) => event.key)).size, completed.length, 'overlapping completion keys must be distinct')
      for (const event of completed) assert.match(event.line, /emitter=wt-suite-lock exit=0/)
    })
  }
}

function overlapHandshake() {
  return `const assert=await import('node:assert/strict'),fs=await import('node:fs');
    function ready(file,call){return new Promise((resolve,reject)=>{
      const watcher=fs.watch('.',check);
      function check(){if(fs.existsSync(file)){watcher.close();resolve()}}check();
      Promise.resolve(call).then((code)=>{watcher.close();
        if(fs.existsSync(file))resolve();else reject(new Error('child exited before ready: '+code))},
      (error)=>{watcher.close();reject(error)});
    })}`
}

function overlapCommand(index, parked) {
  return command(`const fs=await import('node:fs'),release='release-${index}';
    const watcher=fs.watch('.',()=>{if(fs.existsSync(release)){
      watcher.close();${parked ? 'fs.writeFileSync(process.env.WT_SUITE_LOCK_PARK_REQUEST,"synthetic park");' : ''}
      process.exit(${parked ? 17 : 23});
    }});fs.writeFileSync(release+'.ready','');`)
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
    test(`suite-lock overlapping distinct identities with initial ${initialIdentity} in finish order ${order}`, (t) => {
      const f = gateFixture(t), second = `${f.id}_second`
      const args = [0, 1].map((index) => isolatedOverlapArgs(f, index, false))
      const result = runSuiteEntrypoint(f, controlledOverlapBody(f, args, [initialIdentity ? f.id : null, second], order, second))
      assert.equal(result.status, 0, result.stderr)
      assert.equal(result.stdout.match(/CHILD_ID=none/g)?.length, 2, 'both children must omit their caller identities')
      assert.equal(events(f).length, initialIdentity ? 1 : 0, 'first completion must use its own identity or absence')
      const completed = events({ ...f, id: second })
      assert.equal(completed.length, 1, 'second completion must use the newly supplied identity')
      assert.match(completed[0].line, /emitter=wt-suite-lock exit=23 /)
    })
  }
}

test('suite-lock overlapping entry inherits the innermost active identity', (t) => {
  const f = gateFixture(t), second = `${f.id}_second`
  const args = [0, 1, 2].map((index) => isolatedOverlapArgs(f, index, false))
  const result = runSuiteEntrypoint(f, controlledOverlapBody(f, args, [f.id, second, null], [1, 0, 2], second))
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.match(/CHILD_ID=none/g)?.length, 3)
  assert.equal(events(f).length, 1)
  assert.equal(events({ ...f, id: second }).length, 2, 'inherited completion must route to the innermost identity')
})

// The newest identity seen and the innermost active identity differ once the newer call has left.
function leftInnerOverlapBody(f, args, identities) {
  return `${overlapHandshake()}
    const args=${JSON.stringify(args)},identities=${JSON.stringify(identities)},calls=[];
    const enter=async(index)=>{
      if(identities[index]===null)delete process.env.WT_LAUNCHER_AGENT;
      else process.env.WT_LAUNCHER_AGENT=identities[index];
      process.env.WT_SUITE_LOCK_DIR=${JSON.stringify(f.root)}+'/queue-'+index;
      calls[index]=m.runSuiteLockCliEntrypoint(args[index]);await ready('release-'+index+'.ready',calls[index]);
    };
    const leave=async(index)=>{fs.writeFileSync('release-'+index,'');assert.equal(await calls[index],23)};
    try {
      await enter(0);await enter(1);await leave(1);await enter(2);await leave(0);await leave(2);
      assert.equal(process.env.WT_LAUNCHER_AGENT,identities[1],'last leave must restore the newest caller identity');
    } finally {
      for(let index=0;index<args.length;index++)fs.writeFileSync('release-'+index,'');
      await Promise.allSettled(calls);
    }`
}

test('suite-lock entry inherits the active identity, not a newer one whose call has left', (t) => {
  const f = gateFixture(t), second = `${f.id}_second`
  const args = [0, 1, 2].map((index) => isolatedOverlapArgs(f, index, false))
  const result = runSuiteEntrypoint(f, leftInnerOverlapBody(f, args, [f.id, second, null]))
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.match(/CHILD_ID=none/g)?.length, 3)
  assert.equal(events({ ...f, id: second }).length, 1, 'only the call that supplied the newer identity routes there')
  assert.equal(events(f).length, 2, 'an entry with no identity must inherit the still-active outer identity')
})
