import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { laneHostStateRoot } from '../../../../../plugin/bin/lib/host/lane-host-dir.mjs'

export const plugin = fileURLToPath(new URL('../../../../../plugin/', import.meta.url))
const preload = fileURLToPath(new URL('../../../../test-support/launcher-state-preload.mjs', import.meta.url))
const realParent = path.dirname(laneHostStateRoot())

export function gateFixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'launcher-gate-'))
  const id = `fake_${randomUUID()}`, stateRoot = path.join(root, 'state/x')
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: root, USERPROFILE: root }
  Object.assign(env, { NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`, WT_LANE_HOST_STATE: stateRoot,
    WT_LAUNCHER_AGENT: id, CLAUDE_CODE_SESSION_ID: 'fake_session', WT_SUITE_LOCK_DIR: path.join(root, 'queue'),
    WT_SUITE_LOCK_BROKER: '', WT_SUITE_LOCK: '0' })
  mkdirSync(stateRoot, { recursive: true })
  t.after(() => {
    assert.equal(existsSync(path.join(realParent, 'wt-launcher-events', id)), false, 'fake launcher must never reach real state')
    rmSync(root, { recursive: true, force: true })
  })
  return { root, id, env, stateRoot }
}

export function runCli(f, name, args, extra = {}) {
  return spawnSync(process.execPath, [path.join(plugin, 'bin', name), ...args], {
    cwd: f.root, env: { ...f.env, ...extra }, encoding: 'utf8', timeout: 15_000,
  })
}

export const gateScript = `import {laneHostStateRoot} from ${JSON.stringify(new URL('../../../../../plugin/bin/lib/host/lane-host-dir.mjs', import.meta.url).href)};
console.log('STATE='+laneHostStateRoot()); console.log('CHILD_ID='+(process.env.WT_LAUNCHER_AGENT??'none'));`
export const command = (body = '') => [process.execPath, '--input-type=module', '-e', gateScript + body]
export const gateArgs = (f, flags = [], body = '') => ['--name', 'probe', '--out-dir', f.root, ...flags, '--', ...command(body)]
export function assertState(f, result) {
  const output = result.stdout.includes('STATE=') ? result.stdout : artifact(f, 'log')
  assert.ok(output.includes(`STATE=${f.stateRoot}\n`), 'fixture must resolve the isolated state root')
}
export function events(f) {
  const directory = path.join(path.dirname(f.stateRoot), 'wt-launcher-events', f.id, 'pending')
  return existsSync(directory) ? readdirSync(directory).map((name) => JSON.parse(readFileSync(path.join(directory, name), 'utf8'))) : []
}
export const artifact = (f, suffix) => readFileSync(path.join(f.root, `probe.${suffix}`), 'utf8')
