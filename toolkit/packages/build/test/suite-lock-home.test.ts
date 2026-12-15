import * as fs from 'node:fs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path, { join, resolve, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it } from 'vitest'
import { moduleSandbox } from './helpers/module-sandbox.js'

const LOCK = new URL('../../../../plugin/bin/lib/suite-lock.mjs', import.meta.url).href
const ARTIFACT = new URL('../../../../plugin/bin/lib/artifact-server.mjs', import.meta.url).href
const SANDBOX = new URL('../../../../plugin/bin/lib/host/lane-sandbox.mjs', import.meta.url).href
const RESOLVER = new URL('../../../../plugin/bin/lib/host/suite-lock-dir.mjs', import.meta.url).href
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function privateHome(): string {
  const root = mkdtempSync(join(tmpdir(), 'wt-lock-home-'))
  roots.push(root)
  return root
}

function probe(options: Record<string, unknown> = {}, account?: unknown) {
  const home = privateHome()
  const process = Object.assign(new EventEmitter(), { env: { HOME: home, USERPROFILE: home },
    platform: 'linux', pid: 4242, argv: ['node', 'fixture'], cwd: () => home,
    stderr: new EventEmitter(), stdout: new EventEmitter() })
  const os = { tmpdir: () => home, homedir: () => home, userInfo: () => {
    if (account instanceof Error) throw account
    return { homedir: account === undefined ? join(home, 'account') : account }
  } }
  const sandbox = moduleSandbox({ 'node:fs': fs, 'node:os': os,
    'node:path': { ...path, resolve: (...parts: string[]) => path.resolve(home, ...parts) } }, {
    process, Date: class extends Date { static override now() { return 1_800_000_000_000 } },
  })
  const load = (url: string) => sandbox.load(fileURLToPath(url))
  const lock = load(LOCK)
  let value: { root?: unknown; code?: string; message?: string; cause?: string | undefined }
  try { value = { root: (lock.suiteLeaseDomain as (options: object) => string)(options) } }
  catch (error) {
    const failure = error as Error & { code: string; cause?: Error }
    value = { code: failure.code, message: failure.message, cause: failure.cause?.message }
  }
  return { home, value, lock, load }
}

const expectedRoot = (home: string, platform: string) => platform === 'darwin'
  ? join(home, 'Library', 'Application Support', 'wt-suite-lock')
  : platform === 'win32' ? join(home, 'AppData', 'Local', 'wt-suite-lock') : join(home, '.local', 'state', 'wt-suite-lock')

describe('suite lock OS home resolution', () => {
  it('keeps the account lock root when HOME and USERPROFILE are pinned to another directory', () => {
    const { home, value, lock } = probe()
    const expected = join(home, 'account', '.local', 'state', 'wt-suite-lock')
    expect(value.root).toBe(expected)
    for (const name of ['readSuiteLock', 'readSuiteLockStatus']) {
      expect((lock[name] as () => { root: string })().root, 'HOME-pinned gates must use the account root').toBe(expected)
    }
  })

  it.each(['linux', 'darwin', 'win32'])('uses OS user information rather than caller home variables on %s', (platform) => {
    const realHome = privateHome()
    const { value } = probe({ env: { HOME: '/caller-home', USERPROFILE: '/caller-profile' }, platform }, realHome)
    expect(value.root).toBe(expectedRoot(realHome, platform))
  })

  it('names an unavailable OS home instead of falling back to a caller-controlled HOME', () => {
    const { value } = probe({}, new Error('no account entry'))
    expect(value.code).toBe('WT_SUITE_LOCK_HOME_UNAVAILABLE')
    expect(value.message).toContain('WT_SUITE_LOCK_DIR=<shared-directory> wt-suite-lock run -- <command>')
    expect(value.cause).toBe('no account entry')
  })

  it.each(['', 'relative-home', null])('refuses an invalid OS home (%s) without a plausible fallback', (home) => {
    expect(probe({}, home).value.code).toBe('WT_SUITE_LOCK_HOME_UNAVAILABLE')
  })
})

describe('suite lock OS home resolution — overrides', () => {
  it.each(['linux', 'darwin', 'win32'])('keeps WT_SUITE_LOCK_DIR first and does not require OS home on %s', (platform) => {
    const root = privateHome()
    const { value } = probe({ env: { WT_SUITE_LOCK_DIR: root, XDG_STATE_HOME: '/other-state', LOCALAPPDATA: '/other-local' }, platform }, new Error('unavailable'))
    expect(value.root).toBe(resolve(root))
  })

  it.each(['linux', 'darwin', 'win32'])('preserves deliberate XDG_STATE_HOME without OS home on %s', (platform) => {
    const state = privateHome()
    const { value } = probe({ env: { XDG_STATE_HOME: state, LOCALAPPDATA: '/other-local' }, platform }, new Error('unavailable'))
    expect(value.root).toBe(join(state, 'wt-suite-lock'))
  })

  it('preserves LOCALAPPDATA on Windows without OS home', () => {
    const state = privateHome()
    const { value } = probe({ env: { LOCALAPPDATA: state }, platform: 'win32' }, new Error('unavailable'))
    expect(value.root).toBe(join(state, 'wt-suite-lock'))
  })

  it.each(['linux', 'darwin', 'win32'])('ignores relative XDG_STATE_HOME on %s', (platform) => {
    const realHome = privateHome()
    const { value } = probe({ env: { XDG_STATE_HOME: 'state' }, platform }, realHome)
    expect(value.root, 'relative XDG state must fall back to the account default').toBe(expectedRoot(realHome, platform))
  })

  it('falls through relative XDG_STATE_HOME to absolute LOCALAPPDATA on Windows', () => {
    const state = privateHome()
    const { value } = probe({ env: { XDG_STATE_HOME: 'state', LOCALAPPDATA: state }, platform: 'win32' }, new Error('unavailable'))
    expect(value.root).toBe(join(state, 'wt-suite-lock'))
  })
})

describe('suite lock OS home resolution — consumers', () => {
  it('keeps the artifact server following its existing HOME contract', () => {
    const { home, load } = probe()
    expect((load(ARTIFACT).artifactStateDir as (env: object) => string)({})).toBe(join(home, '.local', 'state', 'wt-artifact-server'))
  })

  it('resolves a broker domain without any OS home lookup', () => {
    const { value } = probe({ env: { WT_SUITE_LOCK_BROKER: '/lane/lock/broker.sock' } }, new Error('unavailable'))
    expect(value.root).toBe('broker:/lane/lock/broker.sock')
  })
})

describe('suite lock Windows writable preflight', () => {
  const accountHome = 'C:\\Users\\owner'
  const pinnedHome = 'C:\\private'
  const defaultRoot = win32.join(accountHome, 'AppData', 'Local', 'wt-suite-lock')
  it.each([
    [{ HOME: pinnedHome }, defaultRoot],
    [{ USERPROFILE: pinnedHome }, defaultRoot],
    [{ HOME: pinnedHome, USERPROFILE: pinnedHome }, defaultRoot],
    [{ LOCALAPPDATA: 'D:\\state' }, 'D:\\state\\wt-suite-lock'],
    [{ XDG_STATE_HOME: 'D:\\xdg', LOCALAPPDATA: 'D:\\state' }, 'D:\\xdg\\wt-suite-lock'],
    [{ XDG_STATE_HOME: 'state' }, defaultRoot],
    [{ XDG_STATE_HOME: 'state', LOCALAPPDATA: 'D:\\state' }, 'D:\\state\\wt-suite-lock'],
    [{ WT_SUITE_LOCK_DIR: 'D:\\lock', XDG_STATE_HOME: 'D:\\xdg' }, 'D:\\lock'],
  ])('agrees with the shared resolver under Windows path semantics: %j', (overrides, expected) => {
    const env = { HOME: accountHome, USERPROFILE: accountHome, ...overrides }
    const { load } = probe({}, accountHome)
    const writable = (load(SANDBOX).laneWritableForLaunch as (options: object) => (file: string) => boolean)({
      cwd: 'C:\\work\\tree', env, optionEnv: {}, platform: 'win32', fs: { realpath: () => null, readText: () => null },
    })
    expect({ actual: writable(win32.join(expected, 'holder.json')), obsolete: writable('C:\\private\\AppData\\Local\\wt-suite-lock\\holder.json') },
      'preflight must admit the account lock and reject the private lock').toEqual({ actual: true, obsolete: false })
    expect((load(RESOLVER).suiteLockDir as (...args: unknown[]) => string)(env, undefined, 'win32', win32)).toBe(expected)
  })
})
