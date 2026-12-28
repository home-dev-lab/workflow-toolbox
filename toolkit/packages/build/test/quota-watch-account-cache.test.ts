import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { quotaCli } from './helpers/private-quota-cli.js'
// @ts-expect-error shared runtime fixture has no declaration
import { fixedDate } from '../../../test-support/in-process-plugin.mjs'

const TOKEN = 'token-abc123abc123'
const roots: string[] = []
const fingerprintOf = (uuid: string) => createHash('sha256').update(uuid).digest('hex').slice(0, 8)
const Date = fixedDate(1_800_000_000_000)
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

// `age`: the entry already exists when the watcher starts, that many ms old. Without it, it appears after the baseline.
type Seed = { key: string, fileKey: string, uuid?: string, age?: number }
type Session = { configSet?: boolean, sessionFlag?: string | undefined, switchDuringProbe?: boolean, differentOsHome?: boolean, osHomeOnly?: boolean }

function competingHome(home: string) {
  const root = join(home, '.claude')
  mkdirSync(root, { recursive: true })
  const account = JSON.stringify({ oauthAccount: { accountUuid: 'competing-account' } })
  writeFileSync(join(home, '.claude.json'), account)
  writeFileSync(join(root, '.claude.json'), account)
  writeFileSync(join(root, '.quota-cache.json'), JSON.stringify({ at: Date.now(), data: {
    configDir: root, accountKey: 'login',
    accountFingerprint: createHash('sha256').update('competing-account').digest('hex').slice(0, 8),
    five_hour: { pct: 77 }, seven_day: { pct: 77 },
  } }))
  return home
}

function fixture(session: Session) {
  const home = mkdtempSync(join(tmpdir(), 'wt-quota-account-'))
  roots.push(home)
  const root = join(home, '.claude')
  mkdirSync(root)
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'home-account' } }))
  writeFileSync(join(root, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'quota-fixture-account' } }))
  const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home }
  const competing = join(home, 'competing-home')
  if (session.differentOsHome) {
    env.HOME = competingHome(competing)
    // osHomeOnly: the injected OS home differs from both variables and uniquely reaches the session tree.
    if (session.osHomeOnly) [env.WT_FIXTURE_OS_HOME, env.USERPROFILE] = [home, competingHome(join(home, 'competing-profile'))]
  }
  delete env.WT_SESSION_CONFIG_DIR_SET
  if (session.sessionFlag !== undefined) env.WT_SESSION_CONFIG_DIR_SET = session.sessionFlag
  delete env.CLAUDE_CONFIG_DIR
  if (session.configSet !== false) env.CLAUDE_CONFIG_DIR = root
  return { root, env, home, competing }
}

async function run(keys: Array<string | null>, seed?: Seed, tokenEnv = '', session: Session = {}, stated: Record<string, unknown> = {}) {
  const { root, env, home, competing } = fixture(session)
  const competingCache = session.differentOsHome ? readFileSync(join(competing, '.claude', '.quota-cache.json'), 'utf8') : undefined
  if (seed?.age !== undefined) seedCache(root, seed)
  const sleep = join(root, 'sleep')
  let count = 0, childFlag = '', childConfigDir = '', cycle = 0
  let initialCaches: string[] = [], initialLogin: Record<string, unknown> = {}
  const result = quotaCli('wt-quota-watch.mjs', {
    home, args: ['--poll', '5', '--timeout', '3'],
    env: { ...env, CLAUDE_CODE_OAUTH_TOKEN: tokenEnv, WT_QUOTA_WATCH_TEST_SLEEP_LOG: sleep, WT_QUOTA_WATCH_TEST_MAX_CYCLES: '2' },
    probe: (childEnv) => {
      childFlag = childEnv.WT_SESSION_CONFIG_DIR_SET!; childConfigDir = childEnv.CLAUDE_CONFIG_DIR!
      const n = count++, key = keys[Math.min(n, keys.length - 1)]
      if (session.switchDuringProbe && n === 0) writeFileSync(join(root, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'changed-account' } }))
      return { configDir: childConfigDir, ...(key === null ? {} : { accountKey: key }), ...stated, five_hour: { pct: n ? 10 : 40 }, seven_day: { pct: n ? 10 : 40 } }
    },
    fs: { appendFileSync: afterEachCall(writeSleep, () => {
      if (cycle++ !== 0) return
      initialCaches = cacheFiles(root)
      initialLogin = initialCaches.includes('.quota-cache.json') ? JSON.parse(readFileSync(join(root, '.quota-cache.json'), 'utf8')).data : {}
      if (!seed) for (const name of cacheFiles(root)) rmSync(join(root, name))
      else if (seed.age === undefined) seedCache(root, seed)
    }) },
  })
  expect(result.status).toBe(0)
  return { stdout: result.stdout, initialCaches, initialLogin, root, childConfigDir, childFlag, count,
    competingCacheUntouched: competingCache === (session.differentOsHome ? readFileSync(join(competing, '.claude', '.quota-cache.json'), 'utf8') : undefined), caches: cacheFiles(root) }
}

/** Forward every call to the injected append (the real one here), then run `after`: the watcher's sleep boundary. */
function afterEachCall(append: typeof writeSleep, after: () => void): typeof writeSleep {
  return (...args) => { append(...args); after() }
}

import { appendFileSync as writeSleep } from 'node:fs'
const cacheFiles = (root: string) => readdirSync(root).filter((name) => /^\.quota-cache.*\.json$/.test(name))
function seedCache(root: string, seed: Seed) {
  writeFileSync(join(root, seed.fileKey === 'login' ? '.quota-cache.json' : `.quota-cache.${seed.fileKey}.json`), JSON.stringify({ at: Date.now() - (seed.age ?? 0), data: {
    configDir: root, accountKey: seed.key, accountFingerprint: createHash('sha256').update(seed.uuid ?? 'quota-fixture-account').digest('hex').slice(0, 8), five_hour: { pct: 99 }, seven_day: { pct: 99 },
  } }))
}

describe('quota watcher account cache', () => {
  it('never writes a token account cache', async () => {
    const result = await run([TOKEN], undefined, 'fixture-token')
    expect(result.initialCaches).toEqual([])
    expect(result.caches).toEqual([])
  })
  it('refuses a foreign login-file reading seeded after the live baseline', async () => {
    const result = await run(['login'], { key: TOKEN, fileKey: 'login' })
    expect(result.count).toBe(2)
    expect(result.stdout).not.toMatch(/^QUOTA .*99%/m)
  })
  it('reads its own token-keyed file in steady state', async () => {
    const result = await run([TOKEN], { key: TOKEN, fileKey: TOKEN }, 'fixture-token')
    expect(result.count).toBe(1)
    expect(result.stdout).toContain('99%')
  })
  it('re-baselines on an account key change without a drop or reset', async () => {
    const result = await run([TOKEN, 'token-def456def456'], undefined, 'fixture-token')
    expect(result.stdout).toContain('QUOTA ACCOUNT CHANGED:')
    expect(result.stdout).not.toMatch(/QUOTA (DROP|RESET)/)
  })
  it('does not cache ambiguous legacy readings in a token session', async () => {
    const result = await run([null], { key: 'login', fileKey: 'login' }, 'fixture-token')
    expect(result.initialCaches).toEqual([])
    expect(result.count).toBe(2)
    expect(result.stdout).not.toMatch(/^QUOTA .*99%/m)
  })
  it('unsafe account keys leave live probing and notices working', async () => {
    const result = await run(['../escape'], undefined, 'fixture-token')
    expect(result.initialCaches).toEqual([])
    expect(result.count).toBe(2)
    expect(result.caches).toEqual([])
    expect(result.stdout).toContain('QUOTA WATCH ARMED:')
    expect(result.stdout).not.toContain('internal watcher error')
  })
})

// The harness strips CLAUDE_CODE_OAUTH_TOKEN from what it starts, so the watcher of a token session runs without it
// while the probe still finds the token on the session process. These are the fields a user probe states on each path:
// the token path names the credential and no cache, the login path names both.
const TOKEN_PATH = { readVia: 'token', readKey: TOKEN, identity: TOKEN, askedAt: 1_800_000_000_000, source: 'ratelimit-headers (setup-token session)' }
const LOGIN_PATH = { readVia: 'login', cacheKey: 'login', identity: fingerprintOf('quota-fixture-account'), askedAt: 1_800_000_000_000 }

describe('quota watcher of a token session, token absent from its own environment', () => {
  it('never files the token reading as the login reading', async () => {
    const result = await run([TOKEN], undefined, '', {}, TOKEN_PATH)
    expect(result.initialCaches).toEqual([])
    expect(result.caches).toEqual([])
  })
  it('does not take the login cache for its own reading', async () => {
    const result = await run([TOKEN], { key: 'login', fileKey: 'login' }, '', {}, TOKEN_PATH)
    expect(result.count).toBe(2)
    expect(result.stdout).not.toMatch(/^QUOTA .*99%/m)
  })
  it('reads the token file of the key its probe states', async () => {
    const result = await run([TOKEN], { key: TOKEN, fileKey: TOKEN }, '', {}, TOKEN_PATH)
    expect(result.count).toBe(1)
    expect(result.stdout).toContain('99%')
  })
})

describe('quota watcher and a reading cached before its own live reading', () => {
  it.each([
    { session: 'token absent from its environment', tokenEnv: '', stated: TOKEN_PATH },
    { session: 'token in its environment', tokenEnv: 'fixture-token', stated: {} },
  ])('announces no crossing from it: $session', async ({ tokenEnv, stated }) => {
    const result = await run([TOKEN], { key: TOKEN, fileKey: TOKEN, age: 60_000 }, tokenEnv, {}, stated)
    expect(result.stdout).not.toMatch(/crossed the (80|90|95)% threshold/)
    expect(result.count).toBe(2)
  })
})

describe('quota watcher of a login reading that states its path', () => {
  it('control: a pool-keyed login reading still refills the login cache', async () => {
    const result = await run([TOKEN], { key: 'login', fileKey: 'login' }, '', {}, LOGIN_PATH)
    expect(result.initialCaches).toEqual(['.quota-cache.json'])
    expect(result.count).toBe(1)
  })
  it('files it in the login cache even when the environment holds a token', async () => {
    const result = await run([TOKEN], undefined, 'fixture-token', {}, { readVia: 'login' })
    expect(result.initialCaches).toEqual(['.quota-cache.json'])
  })
})

describe('quota watcher inherited session config decision', () => {
  it.each([
    { flag: '0', configSet: true, uuid: 'home-account', accepted: true },
    { flag: '0', configSet: true, uuid: 'quota-fixture-account', accepted: false },
    { flag: '1', configSet: false, uuid: 'quota-fixture-account', accepted: true },
    { flag: '1', configSet: false, uuid: 'home-account', accepted: false },
  ])('inherited flag $flag with configSet=$configSet: cache $uuid accepted=$accepted', async ({ flag, configSet, uuid, accepted }) => {
    const result = await run(['login'], { key: 'login', fileKey: 'login', uuid }, '', { configSet, sessionFlag: flag })
    expect(result.count, 'only the session-selected account cache may avoid a second live probe').toBe(accepted ? 1 : 2)
    expect(result.stdout.includes('99%')).toBe(accepted)
    expect(result.childFlag).toBe(flag)
  })
  it.each([
    { flag: '0', configSet: true, expected: '0' },
    { flag: '1', configSet: false, expected: '1' },
    ...[undefined, '', 'other'].flatMap((flag) => [
      { flag, configSet: true, expected: '1' },
      { flag, configSet: false, expected: '0' },
    ]),
  ])('passes decided child flag $expected for inherited=$flag and configSet=$configSet', async ({ flag, configSet, expected }) => {
    const result = await run(['login'], undefined, '', { configSet, sessionFlag: flag })
    expect(result.childFlag).toBe(expected)
  })
})

describe('quota watcher session cache identity', () => {
  it('reads the hook login cache for a pool-keyed login session', async () => {
    const result = await run([TOKEN], { key: 'login', fileKey: 'login' })
    expect(result.count).toBe(1)
    expect(result.stdout).toContain('99%')
    expect(result.initialCaches).toEqual(['.quota-cache.json'])
  })
  it('fingerprints the home global config when the session did not set a config dir', async () => {
    const result = await run(['login'], { key: 'login', fileKey: 'login', uuid: 'home-account' }, '', { configSet: false })
    expect(result.count).toBe(1)
    expect(result.stdout).toContain('99%')
    expect(result.childFlag).toBe('0')
  })
  it('fingerprints the config-dir global config when the session explicitly set the default dir', async () => {
    const result = await run(['login'], { key: 'login', fileKey: 'login' }, '', { configSet: true })
    expect(result.count).toBe(1)
    expect(result.stdout).toContain('99%')
    expect(result.childFlag).toBe('1')
  })
  it('rejects a mismatched fingerprint in the pool login cache', async () => {
    const result = await run([TOKEN], { key: 'login', fileKey: 'login', uuid: 'foreign-account' })
    expect(result.count).toBe(2)
    expect(result.stdout).not.toMatch(/^QUOTA .*99%/m)
  })
  it('discards a pool login reading when identity changes across the probe', async () => {
    const result = await run([TOKEN], undefined, '', { switchDuringProbe: true })
    expect(result.stdout).toContain('reading discarded, probing again next poll')
    expect(result.initialCaches).toEqual([])
    expect(result.count).toBe(2)
  })
})

describe('quota watcher home resolution under injected win32 semantics', () => {
  it.each([
    { sessionFlag: '0', configSet: true, uuid: 'home-account', childFlag: '0' },
    { sessionFlag: '1', configSet: false, uuid: 'quota-fixture-account', childFlag: '1' },
    { sessionFlag: undefined, configSet: false, uuid: 'home-account', childFlag: '0' },
  ])('uses USERPROFILE over a competing HOME under injected win32 semantics: flag=$sessionFlag configSet=$configSet', async ({ sessionFlag, configSet, uuid, childFlag }) => {
    const result = await run(['login'], { key: 'login', fileKey: 'login', uuid }, '', { sessionFlag, configSet, differentOsHome: true })
    expect(result.count).toBe(1)
    expect(result.stdout).toContain('99%')
    expect(result.stdout).not.toMatch(/^QUOTA .*77%/m)
    expect(result.initialLogin.accountFingerprint).toBe(createHash('sha256').update(uuid).digest('hex').slice(0, 8))
    expect(result.initialLogin.configDir).toBe(result.root)
    expect(result.childConfigDir).toBe(result.root)
    expect(result.initialCaches).toEqual(['.quota-cache.json'])
    expect(result.competingCacheUntouched).toBe(true)
    expect(result.childFlag).toBe(childFlag)
  })
  it('follows the injected OS home when it differs from both HOME and USERPROFILE', async () => {
    const result = await run(['login'], { key: 'login', fileKey: 'login', uuid: 'home-account' }, '', { configSet: false, differentOsHome: true, osHomeOnly: true })
    expect(result.count).toBe(1)
    expect(result.stdout).toContain('99%')
    expect(result.stdout).not.toMatch(/^QUOTA .*77%/m)
    expect(result.initialLogin.accountFingerprint).toBe(createHash('sha256').update('home-account').digest('hex').slice(0, 8))
    expect(result.childConfigDir).toBe(result.root)
  })
})

const OWN_LOGIN = fingerprintOf('quota-fixture-account')
const OTHER_TOKEN = 'token-def456def456'
const RESET_AT = new Date(1_800_400_000_000).toISOString()
const bothWindows = (pct: number) => ({ five_hour: { pct, resets_at: RESET_AT }, seven_day: { pct, resets_at: RESET_AT } })

/** A login session measures `live`; `entry` then appears in the login cache file before each later poll. */
function watchStored(entry: Record<string, unknown>, live: (call: number) => Record<string, unknown>, cycles = 2) {
  const { root, env, home } = fixture({})
  const cache = join(root, '.quota-cache.json')
  let count = 0
  const store = () => writeFileSync(cache, JSON.stringify({ at: Date.now(), data: { configDir: root, accountFingerprint: OWN_LOGIN, ...entry } }))
  const result = quotaCli('wt-quota-watch.mjs', {
    home, args: ['--poll', '5', '--timeout', '3'],
    env: { ...env, CLAUDE_CODE_OAUTH_TOKEN: '', WT_QUOTA_WATCH_TEST_SLEEP_LOG: join(root, 'sleep'), WT_QUOTA_WATCH_TEST_MAX_CYCLES: String(cycles) },
    probe: () => ({ configDir: root, ...live(count++) }),
    fs: { appendFileSync: afterEachCall(writeSleep, store) },
  })
  expect(result.status).toBe(0)
  return { stdout: result.stdout, count }
}

// Every shape says in one of its own fields that another account was measured; the file and the login fingerprint are ours.
const FOREIGN_LOGIN_ENTRIES = [
  { mark: 'identity', entry: { accountKey: 'login', identity: OTHER_TOKEN } },
  { mark: 'the key it was relabelled from', entry: { accountKey: 'login', sourceAccountKey: OTHER_TOKEN } },
  { mark: 'the identity of another login', entry: { accountKey: 'login', cacheKey: 'login', readVia: 'login', identity: fingerprintOf('another-account') } },
  { mark: 'a pool name and another identity', entry: { accountKey: TOKEN, sourceAccountKey: TOKEN, cacheKey: 'login', readVia: 'login', identity: OTHER_TOKEN } },
]
const ownLive = () => ({ accountKey: 'login', ...bothWindows(40) })

describe('quota watcher and a stored reading of another account', () => {
  it.each(FOREIGN_LOGIN_ENTRIES)('keeps its own figure when the foreign one is lower: $mark', ({ entry }) => {
    const result = watchStored({ ...entry, ...bothWindows(12) }, ownLive)
    expect(result.stdout).not.toMatch(/QUOTA (DROP|RESET)|12%/)
    expect(result.count).toBe(2)
  })
  it.each(FOREIGN_LOGIN_ENTRIES)('keeps its own figure when the foreign one is higher: $mark', ({ entry }) => {
    const result = watchStored({ ...entry, ...bothWindows(99) }, ownLive)
    expect(result.stdout).not.toMatch(/crossed the|99%/)
    expect(result.count).toBe(2)
  })
  it('reports no reading, and no figure, when only foreign readings are left', () => {
    const result = watchStored({ accountKey: 'login', identity: OTHER_TOKEN, ...bothWindows(12) }, (call) => call === 0 ? ownLive() : {}, 4)
    expect(result.stdout).toContain('QUOTA WATCH DEGRADED: probe output INVALID (missing window(s): five_hour,seven_day)')
    expect(result.stdout).not.toMatch(/QUOTA (DROP|RESET)|12%/)
  })
  it.each([
    { reading: 'measured with a token', stated: { identity: OTHER_TOKEN } },
    { reading: 'measured with a token and labelled login', stated: { ...LOGIN_PATH, identity: OTHER_TOKEN } },
    { reading: 'of another login', stated: { ...LOGIN_PATH, identity: fingerprintOf('another-account') } },
  ])('never files under the login a live reading $reading', async ({ stated }) => {
    const result = await run(['login'], undefined, '', {}, stated)
    expect(result.initialCaches).toEqual([])
  })
  it('does not take the login figure for a session whose live reading was measured with a token', () => {
    const result = watchStored({ accountKey: 'login', identity: OWN_LOGIN, ...bothWindows(12) }, () => ({ ...ownLive(), identity: OTHER_TOKEN }))
    expect(result.stdout).not.toMatch(/QUOTA (DROP|RESET)|12%/)
    expect(result.count).toBe(2)
  })
})

describe('quota watcher and its own account read by a second session', () => {
  it.each([
    { shape: 'the bundled probe, no identity', entry: { accountKey: 'login' } },
    { shape: 'a probe that states the identity', entry: { accountKey: 'login', cacheKey: 'login', readVia: 'login', identity: OWN_LOGIN } },
    { shape: 'a login known by its pool name', entry: { accountKey: TOKEN, sourceAccountKey: TOKEN, cacheKey: 'login', readVia: 'login', identity: OWN_LOGIN } },
  ])('uses that reading without a gap: $shape', ({ entry }) => {
    const result = watchStored({ ...entry, ...bothWindows(82) }, ownLive)
    expect(result.count, 'the stored reading replaces the second live probe').toBe(1)
    expect(result.stdout).toContain('QUOTA 5h: 82% — crossed the 80% threshold')
    expect(result.stdout).not.toContain('DEGRADED')
  })
})
