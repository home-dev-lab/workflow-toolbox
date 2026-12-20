import * as realFs from 'node:fs'
import { resolve } from 'node:path'
import { moduleSandbox } from './module-sandbox.js'
import { fixtureKey } from './fixture-path.js'
import { virtualFixturePaths } from '../../../../test-support/fixture-paths.mjs'

// Production's own node:fs sees none of the virtual tree, nor the runner's files: every path answers ENOENT (these
// virtual paths do not exist on any runner), so disposing the virtual runtime directory touches nothing real.
function absentFs() {
  const absent = (file: unknown) => { throw Object.assign(new Error(`ENOENT: no such file or directory, '${String(file)}'`), { code: 'ENOENT' }) }
  const realpathSync = Object.assign((file: unknown) => absent(file), { native: (file: unknown) => absent(file) })
  return { constants: realFs.constants, existsSync: () => false, realpathSync, statSync: absent, lstatSync: absent, accessSync: absent,
    readFileSync: absent, readdirSync: absent, rmSync: absent, mkdirSync: absent, writeFileSync: absent, copyFileSync: absent, openSync: absent }
}

// Mount plans describe Linux paths even when the test runner is hosted elsewhere.
export function gitHistoryAliasPlan() {
  const root = '/fixture', repo = `${root}/repo`, alias = `${root}/history-alias`
  const directories = new Set([root, repo, `${repo}/.git`, `${root}/home`, '/usr/bin', '/bin'])
  const canonical = (file: string) => fixtureKey(file).replace(alias, `${repo}/.git`)
  const fs = { exists: (file: string) => directories.has(canonical(file)) || file === '/usr/bin/bwrap' || file.endsWith('broker.sock'),
    isDir: (file: string) => directories.has(canonical(file)), isFile: (file: string) => file === '/usr/bin/git',
    isExecutable: () => true, realpath: canonical, readText: () => null, ensureDir: () => {}, ensureFile: () => {}, copy: () => {} }
  const spawnSync = () => ({ status: 0, stdout: `${repo}/.git\n${repo}/.git\n`, stderr: '' })
  const sandbox = moduleSandbox({ 'node:child_process': { spawnSync }, 'node:path': virtualFixturePaths, 'node:fs': absentFs(),
    'node:os': { userInfo: () => ({ homedir: '/fixture/home' }) },
    './pid-namespace.mjs': { processStartTime: () => 420 }, './lane-host-dir.mjs': { laneHostStateRoot: () => '/fixture/state' } },
  { process: { env: { PATH: '/usr/bin:/bin' }, execPath: '/usr/bin/node', platform: 'linux', pid: 42 }, console })
  const { resolveLaneSandbox } = sandbox.load(resolve(import.meta.dirname, '../../../../../plugin/bin/lib/host/lane-sandbox.mjs')) as {
    resolveLaneSandbox: (options: Record<string, unknown>) => { wrap: (command: string, args: string[]) => [string, string[]]; dispose: () => void }
  }
  const plan = resolveLaneSandbox({ profile: 'opencode', bin: '/usr/bin/node', cwd: repo, readonlyCwd: true, hideGitHistory: true,
    platform: 'linux', bwrap: '/usr/bin/bwrap', socat: null, probe: () => ({ ok: true }), fs,
    env: { HOME: `${root}/home`, PATH: '/usr/bin:/bin' }, optionEnv: {}, runtimeParent: root,
    spawnFn: () => ({ kill: () => {}, once: () => {} }), paths: { readable: [alias] } })
  return { plan, alias }
}
