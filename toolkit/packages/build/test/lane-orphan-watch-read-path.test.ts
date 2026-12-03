import { spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, expect, it } from 'vitest'
// @ts-expect-error runtime module
import { laneHostDir } from '../../../../plugin/bin/lib/host/lane-host-dir.mjs'

const roots: string[] = []
const watcher = resolve(__dirname, '../../../../plugin/bin/wt-lane-orphan-watch.mjs')
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function fixture(hostCount: number) {
  const root = mkdtempSync(join(tmpdir(), 'watch-read-path-')); roots.push(root)
  const state = join(root, 'host'), work = join(root, 'work'), proc = join(root, 'proc')
  mkdirSync(work); mkdirSync(state, { mode: 0o700 }); mkdirSync(proc)
  for (let i = 0; i < hostCount; i++) {
    const tree = i === 0 ? work : join(root, 'removed', String(i))
    const host = laneHostDir(tree, { insideSandbox: false, home: root, env: { WT_LANE_HOST_STATE: state } })
    const dir = join(host, 'supervision'); mkdirSync(dir, { recursive: true, mode: 0o700 })
    // Deliberately omit markers: a read-only sweep has no reason to publish one.
    writeFileSync(join(dir, '10-20.json'), JSON.stringify({ runId: '10-20', state: 'launch-failed', worktree: tree }))
  }
  const helpers = join(root, 'helpers.json'); writeFileSync(helpers, '[]')
  return { root, state, work, proc, helpers }
}

function preload(f: ReturnType<typeof fixture>) {
  const file = join(f.root, 'preload.mjs'), counts = join(f.root, 'counts.json')
  writeFileSync(file, `import fs from 'node:fs'; import os from 'node:os'; import {syncBuiltinESMExports} from 'node:module';
const info=os.userInfo;os.userInfo=(...args)=>({...info(...args),homedir:${JSON.stringify(f.root)}});
const read=fs.readFileSync;fs.readFileSync=function(file,...args){if(String(file)==='/proc/self/uid_map')return '0 0 4294967295\\n';return read.call(this,file,...args)};
const list=fs.readdirSync;let markers=0,listings=0,writes=0;
fs.readdirSync=function(file,...args){if(String(file)===${JSON.stringify(f.state)})listings++;if(String(file)==='/proc')return [];return list.call(this,file,...args)};
const stat=fs.statSync;fs.statSync=function(file,...args){if(String(file).endsWith('/worktree'))markers++;return stat.call(this,file,...args)};
const mkdir=fs.mkdirSync;fs.mkdirSync=function(file,...args){if(String(file).startsWith(${JSON.stringify(f.state)}))writes++;return mkdir.call(this,file,...args)};
syncBuiltinESMExports();process.on('exit',()=>fs.writeFileSync(${JSON.stringify(counts)},JSON.stringify({markers,listings,writes})));`)
  return { file, counts }
}

function deletedRegistration(f: ReturnType<typeof fixture>) {
  const env = { ...process.env, HOME: f.root, GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
  expect(spawnSync('git', ['init', f.work], { encoding: 'utf8', env }).status).toBe(0)
  const metadata = join(f.work, '.git', 'worktrees', 'deleted')
  mkdirSync(metadata, { recursive: true })
  writeFileSync(join(metadata, 'gitdir'), `${join(f.root, 'removed', '1', '.git')}\n`)
  writeFileSync(join(metadata, 'commondir'), '../..\n')
  writeFileSync(join(metadata, 'HEAD'), 'ref: refs/heads/fixture\n')
}

function sweep(hostCount: number, deleted = false) {
  const f = fixture(hostCount), seal = preload(f)
  if (deleted) deletedRegistration(f)
  const child = spawnSync(process.execPath, ['--import', pathToFileURL(seal.file).href, watcher, '--project', f.work, '--once'], {
    encoding: 'utf8', env: { ...process.env, WT_LANE_HOST_STATE: f.state, HOME: f.root, USERPROFILE: f.root,
      CLAUDE_CONFIG_DIR: join(f.root, 'config'), CLAUDE_PLUGIN_DATA: join(f.root, 'data'), CLAUDE_CODE_SESSION_ID: '', WT_LANE_WATCH_TEST_HELPERS: f.helpers },
  })
  expect(child.status, child.stderr).toBe(0)
  expect(child.stderr).not.toContain('sweep failed')
  const counts = JSON.parse(readFileSync(seal.counts, 'utf8')) as { markers: number, listings: number, writes: number }
  expect(counts.writes, 'watcher discovery must never create host directories').toBe(0)
  return counts
}

it('bounds actual sweep marker work by pairs plus history at N and 2N, without writes', () => {
  const n = sweep(12), twice = sweep(24)
  expect(n.listings, 'a sweep lists the state root once, never per pair').toBe(1)
  expect(twice.listings).toBe(n.listings)
  expect(n.markers, 'marker reads are bounded by host history, once per sweep').toBeLessThanOrEqual(12)
  expect(twice.markers, 'doubling history at most doubles marker reads').toBeLessThanOrEqual(24)
})

it('continues the sweep when a registered worktree with supervision records was deleted', () => {
  expect(sweep(2, true).writes).toBe(0)
})
