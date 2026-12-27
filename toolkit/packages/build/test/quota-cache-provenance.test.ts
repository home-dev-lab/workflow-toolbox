// quota-cache-provenance.test.ts — a cache entry describing a DIFFERENT config dir must
// never be read (or persisted) as a valid measurement.
//
// WHAT THIS PROTECTS: `<configDir>/.quota-cache.json` is a fixed, predictable path any
// process on the machine can write — another profile's own hook/watcher, or a test
// fixture. Observed 2026-08-04: an entry carrying `configDir: "/fake"` was read and
// relayed by the watcher as a real quota drop (5h 12%/7d 30% vs a live 44%/41%). This
// locks the fix at both ends: `readQuotaCache` refuses to READ a foreign entry, and
// `writeQuotaCacheAtomic` refuses to PERSIST one.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
// @ts-expect-error shared runtime fixture has no declaration
import { fixedDate } from '../../../test-support/in-process-plugin.mjs'
import * as fs from 'node:fs'
import * as promises from 'node:fs/promises'
import { moduleSandbox } from './helpers/module-sandbox.js'

const Date = fixedDate(1_800_000_000_000)

const { readQuotaCache, writeQuotaCacheAtomic, quotaCachePathFor, defaultQuotaCachePath } = moduleSandbox({
  'node:fs': fs, 'node:fs/promises': promises,
  'node:crypto': { randomUUID: () => 'fixture-cache-id' },
  'node:os': { homedir: () => '/fixture/home' },
}, { process: { env: {}, platform: 'linux', pid: 41 }, Date }).load(new URL('../../../../plugin/bin/lib/quota-cache.mjs', import.meta.url)) as {
  readQuotaCache: (file: string, ttl?: number, config?: string, account?: string) => Promise<{ data: Record<string, unknown>, at: number, fresh: boolean } | null>
  writeQuotaCacheAtomic: (file: string, data: unknown, config?: string, account?: string) => Promise<void>
  quotaCachePathFor: (config: string, key: unknown) => string
  defaultQuotaCachePath: (config?: string) => string
}

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function mkRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'wt-quota-cache-provenance-'))
  roots.push(root)
  return root
}

function writeRawCache(cachePath: string, at: number, data: unknown) {
  writeFileSync(cachePath, JSON.stringify({ at, data }))
}

const OWN_CONFIG_DIR = '/home/example/.claude'
const FOREIGN_CONFIG_DIR = '/fake'

it('resolves an omitted config directory through the isolated home default', () => {
  expect(defaultQuotaCachePath()).toBe(join('/fixture/home', '.claude/.quota-cache.json'))
})

it.each([[-1, false], [0, true], [299_999, true], [300_000, false], [300_001, false]] as const)('retains the complete cache envelope at age %s', async (age, fresh) => {
  const file = join(mkRoot(), '.quota-cache.json')
  writeRawCache(file, 1_800_000_000_000 - age, { configDir: OWN_CONFIG_DIR, five_hour: { pct: 44 } })
  expect(await readQuotaCache(file, undefined, OWN_CONFIG_DIR)).toEqual({
    at: 1_800_000_000_000 - age, fresh,
    data: { configDir: OWN_CONFIG_DIR, five_hour: { pct: 44 } },
  })
})

describe('account-key cache provenance', () => {
  it('names login and token files compatibly', () => {
    expect(quotaCachePathFor(OWN_CONFIG_DIR, 'login')).toBe(join(OWN_CONFIG_DIR, '.quota-cache.json'))
    expect(quotaCachePathFor(OWN_CONFIG_DIR, 'token-abc123abc123')).toBe(join(OWN_CONFIG_DIR, '.quota-cache.token-abc123abc123.json'))
  })
  it.each(['../escape', '.', '..', 'bad:key', '', 'a'.repeat(65), null, 12])('refuses unsafe key %s', (key) => {
    expect(() => quotaCachePathFor(OWN_CONFIG_DIR, key)).toThrow(/accountKey/)
  })
  it('rejects a foreign account on read', async () => {
    const file = join(mkRoot(), '.quota-cache.json')
    writeRawCache(file, Date.now(), { configDir: OWN_CONFIG_DIR, accountKey: 'token-abc123abc123' })
    expect(await readQuotaCache(file, 300_000, OWN_CONFIG_DIR)).toBeNull()
  })
  it('rejects a foreign account on write', async () => {
    const file = join(mkRoot(), '.quota-cache.json')
    await expect(writeQuotaCacheAtomic(file, { configDir: OWN_CONFIG_DIR, accountKey: 'token-abc123abc123' }, OWN_CONFIG_DIR)).rejects.toThrow(/accountKey/)
  })
  it('accepts a matching token and refuses legacy login data for it', async () => {
    const file = join(mkRoot(), '.quota-cache.token-abc123abc123.json')
    await writeQuotaCacheAtomic(file, { configDir: OWN_CONFIG_DIR, accountKey: 'token-abc123abc123' }, OWN_CONFIG_DIR, 'token-abc123abc123')
    expect(await readQuotaCache(file, 300_000, OWN_CONFIG_DIR, 'token-abc123abc123')).not.toBeNull()
    writeRawCache(file, Date.now(), { configDir: OWN_CONFIG_DIR })
    expect(await readQuotaCache(file, 300_000, OWN_CONFIG_DIR, 'token-abc123abc123')).toBeNull()
  })
})

// What a reading states about itself (`cacheKey`, else `readVia` with `readKey`) outranks the label a caller put on it.
describe('stated identity cache provenance', () => {
  const token = 'token-abc123abc123'
  const own = { configDir: OWN_CONFIG_DIR }
  it.each([
    ['names another cache', 'login', { ...own, accountKey: 'login', cacheKey: token }],
    ['was read with a token', 'login', { ...own, accountKey: 'login', readVia: 'token', readKey: token }],
    ['was read with the saved login', token, { ...own, accountKey: token, readVia: 'login' }],
  ])('rejects on both sides a relabelled reading that %s', async (_case, key, data) => {
    const file = quotaCachePathFor(mkRoot(), key)
    await expect(writeQuotaCacheAtomic(file, data, OWN_CONFIG_DIR, key)).rejects.toThrow(/accountKey/)
    writeRawCache(file, Date.now(), data)
    expect(await readQuotaCache(file, 300_000, OWN_CONFIG_DIR, key)).toBeNull()
  })
  it.each([
    ['names this cache', 'login', { ...own, cacheKey: 'login' }],
    ['was read with the token of this cache', token, { ...own, accountKey: token, readVia: 'token', readKey: token }],
    ['states a token key that is no cache name', 'login', { ...own, readVia: 'token', readKey: '../escape' }],
  ])('keeps a reading that %s', async (_case, key, data) => {
    const file = quotaCachePathFor(mkRoot(), key)
    await writeQuotaCacheAtomic(file, data, OWN_CONFIG_DIR, key)
    expect(await readQuotaCache(file, 300_000, OWN_CONFIG_DIR, key)).not.toBeNull()
  })
  it('ignores a token key that is not a string', async () => {
    const file = quotaCachePathFor(mkRoot(), 'login')
    const data = { ...own, readVia: 'token', readKey: { toString: null } }
    await writeQuotaCacheAtomic(file, data, OWN_CONFIG_DIR)
    expect(await readQuotaCache(file, 300_000, OWN_CONFIG_DIR)).not.toBeNull()
  })
})

describe('readQuotaCache — provenance', () => {
  it('rejects an entry naming a DIFFERENT config dir — the exact poisoned-entry shape observed 2026-08-04', async () => {
    const root = mkRoot()
    const cachePath = join(root, '.quota-cache.json')
    writeRawCache(cachePath, Date.now(), {
      configDir: FOREIGN_CONFIG_DIR,
      five_hour: { pct: 12 },
      seven_day: { pct: 30 },
    })

    const result = await readQuotaCache(cachePath, 300_000, OWN_CONFIG_DIR)
    expect(result).toBeNull()
  })

  it('rejects an entry with NO configDir field (written before the field existed) — unknown provenance, same treatment', async () => {
    const root = mkRoot()
    const cachePath = join(root, '.quota-cache.json')
    writeRawCache(cachePath, Date.now(), { five_hour: { pct: 12 }, seven_day: { pct: 30 } })

    const result = await readQuotaCache(cachePath, 300_000, OWN_CONFIG_DIR)
    expect(result).toBeNull()
  })

  it('accepts an entry naming the CALLER\'S OWN config dir — the control that makes the two rejections above meaningful', async () => {
    const root = mkRoot()
    const cachePath = join(root, '.quota-cache.json')
    writeRawCache(cachePath, Date.now(), {
      configDir: OWN_CONFIG_DIR,
      five_hour: { pct: 44 },
      seven_day: { pct: 41 },
    })

    const result = await readQuotaCache(cachePath, 300_000, OWN_CONFIG_DIR)
    expect(result).not.toBeNull()
    expect(result?.data).toMatchObject({ configDir: OWN_CONFIG_DIR })
  })

  it('accepts the SAME directory spelled with a trailing slash — normalization, not raw string equality', async () => {
    const root = mkRoot()
    const cachePath = join(root, '.quota-cache.json')
    writeRawCache(cachePath, Date.now(), { configDir: `${OWN_CONFIG_DIR}/`, five_hour: { pct: 1 }, seven_day: { pct: 1 } })

    const result = await readQuotaCache(cachePath, 300_000, OWN_CONFIG_DIR)
    expect(result).not.toBeNull()
  })

  it('still rejects a genuinely DIFFERENT sibling directory (normalization must not over-match)', async () => {
    const root = mkRoot()
    const cachePath = join(root, '.quota-cache.json')
    writeRawCache(cachePath, Date.now(), { configDir: `${OWN_CONFIG_DIR}-other`, five_hour: { pct: 1 }, seven_day: { pct: 1 } })

    const result = await readQuotaCache(cachePath, 300_000, OWN_CONFIG_DIR)
    expect(result).toBeNull()
  })

  it('requires expectedConfigDir — a call site that forgets it cannot silently skip the check', async () => {
    const root = mkRoot()
    const cachePath = join(root, '.quota-cache.json')
    writeRawCache(cachePath, Date.now(), { configDir: OWN_CONFIG_DIR, five_hour: { pct: 1 }, seven_day: { pct: 1 } })

    // Deliberately omitting the required third argument — untyped .mjs import, so TS
    // does not itself flag the missing arg; the runtime throw is what this test locks.
    await expect(readQuotaCache(cachePath, 300_000)).rejects.toThrow(/expectedConfigDir is required/)
  })
})

describe('writeQuotaCacheAtomic — provenance', () => {
  it('refuses to persist a reading whose configDir does not match the caller\'s own', async () => {
    const root = mkRoot()
    const cachePath = join(root, '.quota-cache.json')

    await expect(
      writeQuotaCacheAtomic(cachePath, { configDir: FOREIGN_CONFIG_DIR, five_hour: { pct: 1 }, seven_day: { pct: 1 } }, OWN_CONFIG_DIR),
    ).rejects.toThrow(/refusing to persist/)
  })

  it('persists a reading whose configDir matches the caller\'s own', async () => {
    const root = mkRoot()
    const cachePath = join(root, '.quota-cache.json')

    await writeQuotaCacheAtomic(cachePath, { configDir: OWN_CONFIG_DIR, five_hour: { pct: 44 }, seven_day: { pct: 41 } }, OWN_CONFIG_DIR)

    const onDisk = JSON.parse(readFileSync(cachePath, 'utf8'))
    expect(onDisk.data.configDir).toBe(OWN_CONFIG_DIR)
  })

  it('requires expectedConfigDir on write too', async () => {
    const root = mkRoot()
    const cachePath = join(root, '.quota-cache.json')

    // Deliberately omitting the required third argument — see the note above.
    await expect(writeQuotaCacheAtomic(cachePath, { configDir: OWN_CONFIG_DIR })).rejects.toThrow(/expectedConfigDir is required/)
  })
})
