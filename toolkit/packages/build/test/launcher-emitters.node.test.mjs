import assert from 'node:assert/strict'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { laneWorkerEnv } from '../../../../plugin/bin/lib/lane-worker-env.mjs'
import { routeDelegateWake } from '../../../../plugin/bin/lib/delegate-wake.mjs'
import * as routing from '../../../../plugin/bin/lib/launcher-routing.mjs'
import { tsImport } from 'tsx/esm/api'
import { fixedDate } from './helpers/unit-host-clock.mjs'
import { memoryHost, fixtureCrypto } from './helpers/tc-fs-3-memory.mjs'
import { repositoryReads } from './helpers/unit-host-files.mjs'

const { moduleSandbox } = await tsImport('./helpers/module-sandbox.ts', { parentURL: import.meta.url, tsconfig: false })
const entry = fileURLToPath(new URL('../../../../plugin/bin/wt-lane.mjs', import.meta.url))

function fixture() {
  const root = '/launcher-emitter', fs = repositoryReads(memoryHost().fs,
    fileURLToPath(new URL('../../../..', import.meta.url)).replace(/\/$/, ''))
  fs.mkdirSync(root)
  return { root, fs, options: { stateRoot: join(root, 'state'), livenessDir: join(root, 'live'), now: 1768478400000 } }
}

function parse(f, flags, env = {}) {
  const output = [], errors = []
  const process = { env: { HOME: join(f.root, 'home'), PATH: '', ...env },
    cwd: () => f.root, uptime: () => 0, platform: 'linux', pid: 4242, argv: ['/node'],
    stdout: { write: text => output.push(text), on() {} }, stderr: { write: text => errors.push(text), on() {} } }
  const privateFs = { ...f.fs, readFileSync: (file, ...args) => {
    if (file === '/proc/self/uid_map') throw Object.assign(new Error('fixture has no procfs'), { code: 'ENOENT' })
    return f.fs.readFileSync(file instanceof URL ? fileURLToPath(file) : file, ...args)
  } }
  const host = moduleSandbox({ 'node:fs': privateFs, 'node:process': process, 'node:crypto': fixtureCrypto(),
    'node:os': { userInfo: () => ({ homedir: join(f.root, 'home') }), tmpdir: () => f.root },
    'node:child_process': { spawnSync: () => { throw new Error('launcher parsing must not spawn') } } },
  { process, Date: fixedDate(() => 1_800_000_000_000), performance: { timeOrigin: 1_800_000_000_000, now: () => 0 }, console })
  const launcher = host.load(entry)
  assert.deepEqual(output, [], 'importing the launcher must not run its entry')
  assert.deepEqual(errors, [])
  return launcher.parse(['--dir', f.root, '--model', 'test/model', '--brief', join(f.root, 'brief.md'), ...flags])
}

test('explicit launcher identity wins over its environment fallback', (t) => {
  const f = fixture(t), result = parse(f, ['--launcher-agent', 'Agent_123-x'], { WT_LAUNCHER_AGENT: 'fallback' })
  assert.equal(result.launcherAgentId, 'Agent_123-x')
  assert.equal(laneWorkerEnv({}, 'P2', result.launcherAgentId).WT_LAUNCHER_AGENT, 'Agent_123-x')
})

test('environment fallback attributes a lane to its delegate', (t) => {
  const f = fixture(t)
  assert.equal(parse(f, [], { WT_LAUNCHER_AGENT: 'delegate' }).launcherAgentId, 'delegate')
})

for (const id of ['../bad', 'bad id', 'bad\nline']) {
  test(`unsafe launcher ${JSON.stringify(id)} is rejected before spawning`, (t) => {
    const f = fixture(t)
    assert.match(parse(f, ['--launcher-agent', id]).error, /launcher-agent/)
  })
}

test('relaunch flags preserve the original launcher recipient', (t) => {
  const f = fixture(t), flags = routing.launcherRestartFlag({ launcherAgentId: 'Restart_123' }, (id) => id).trim().split(/\s+/)
  assert.equal(parse(f, flags).launcherAgentId, 'Restart_123')
  assert.equal(routing.launcherRestartFlag({}, (id) => id), '')
})

test('transcript recovery WAKE always reaches main', (t) => {
  const f = fixture(t), item = { kind: 'WAKE', target: 'delegate', key: 'wake:test', line: 'WAKE: delegate background task finished' }
  assert.equal(routeDelegateWake(item, { ...f.options, sessionId: 'session' }), item.line)
})

test('session supervision keeps the main notice callback', () => {
  const notice = () => {}, record = { owner: 'session', ownerSessionId: 'session', launcherAgentId: 'delegate' }
  assert.equal(routing.sessionLauncherNotice(record, () => 'session', notice), notice)
  assert.equal(routing.sessionLauncherNotice(record, () => 'foreign', notice), null)
})
