import { afterEach, describe, expect, it } from 'vitest'
// @ts-expect-error shared JavaScript module loader has no declaration
import { fixedDate, importPlugin } from '../../../test-support/in-process-plugin.mjs'
import * as fs from 'node:fs'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const EXPIRY = join(REPO_ROOT, 'plugin/bin/lib/queue-gate-marker-expiry.mjs')
const roots: string[] = []
const Date = fixedDate(1_800_000_000_000)

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function stateDir() {
  const root = mkdtempSync(join(tmpdir(), 'wt-queue-gate-expiry-'))
  roots.push(root)
  const dir = join(root, 'state')
  const sessions = join(root, 'sessions')
  mkdirSync(dir)
  mkdirSync(sessions)
  return { dir, sessions }
}

function marker(dir: string, name: string, record: unknown) {
  const file = join(dir, name)
  writeFileSync(file, `${JSON.stringify(record)}\n`)
  return file
}

function invokeHelper(action: 'scan' | 'one', args: Record<string, unknown>, throwUnlink = false) {
  const { expireMarker, expireOwnedMarkers } = importPlugin(EXPIRY, { realFilesystem: true, fs })
  const options = { ...(args.options as object), ...(throwUnlink ? { unlinkSync: () => {
    throw Object.assign(new Error('read-only directory'), { code: 'EACCES' })
  } } : {}) }
  const result = action === 'scan'
    ? expireOwnedMarkers(args.dir, args.kinds, args.now, options)
    : expireMarker(args.kind, args.file, args.now, options)
  return { ...result, error: result.error?.message }
}

it('rereads the marker contents before deciding whether to remove it', () => {
  const { dir } = stateDir()
  const file = marker(dir, 'queue-reread.json', { at: 100_000_000, open: 1, next: 'first' })
  expect(invokeHelper('one', { kind: 'queue', file, now: 107_200_000 }).expired).toBe(false)
  writeFileSync(file, JSON.stringify({ at: 99_999_999, open: 1, next: 'second' }))
  expect(invokeHelper('one', { kind: 'queue', file, now: 107_200_000 })).toEqual({ expired: true, removed: true, error: undefined })
  expect(existsSync(file)).toBe(false)
})

describe('wt-queue-gate marker expiry', () => {
  it('removes every recognized expired kind in one bounded pass while preserving fresh and unknown records', () => {
    const { dir, sessions } = stateDir()
    const now = Date.now()
    const staleQueue = marker(dir, 'queue-project.json', { at: now - 121 * 60_000, open: 1, next: 'stale' })
    const staleMandate = marker(dir, 'engine-project.json', { declaredAtMs: now - 481 * 60_000, sessionId: 'old-session' })
    const staleCooldown = marker(dir, 'session-project-123456789abc.json', { lastBlockedAt: now - 46 * 60_000 })
    const staleEmission = marker(dir, 'autonomy-watch-dead-session.json', { transcriptMtimeMs: now, mandateDeclaredAtMs: now })
    const staleWatchState = marker(dir, 'autonomy-watch-mandate-dead-session.json', { observedAt: new Date(now).toISOString(), lastMandateKind: 'live' })
    const freshMandate = marker(dir, 'engine-fresh-project.json', { declaredAtMs: now - 5 * 60_000, sessionId: 'live-session' })
    const unknown = marker(dir, 'surprise.json', { keep: true })
    writeFileSync(join(sessions, 'live-session.jsonl'), '')
    const result = invokeHelper('scan', {
      dir,
      kinds: ['queue', 'mandate', 'cooldown', 'watch-emission', 'watch-mandate-state'],
      now,
      options: { sessionTranscriptDir: sessions },
    })

    for (const file of [staleQueue, staleMandate, staleCooldown, staleEmission, staleWatchState]) expect(existsSync(file)).toBe(false)
    expect(existsSync(freshMandate)).toBe(true)
    expect(existsSync(unknown)).toBe(true)
    expect(result.expired).toBe(5)
    expect(result.unknown).toContain('surprise.json')
  })

  it('keeps the reader verdict expired even when opportunistic removal fails', () => {
    const { dir } = stateDir()
    const now = Date.now()
    const queue = marker(dir, 'queue-project.json', { at: now - 121 * 60_000, open: 1, next: 'stale' })
    const result = invokeHelper('one', { kind: 'queue', file: queue, now }, true)

    expect(result.expired).toBe(true)
    expect(result.removed).toBe(false)
    expect(result.error).toBe('read-only directory')
    expect(existsSync(queue)).toBe(true)
  })

  it('uses a queue marker own window rather than deleting a fresh mandate beside it', () => {
    const { dir } = stateDir()
    const now = Date.now()
    const queue = marker(dir, 'queue-project.json', { at: now - 121 * 60_000, open: 1, next: 'stale' })
    const mandate = marker(dir, 'engine-project.json', { declaredAtMs: now - 5 * 60_000, sessionId: 'live-session' })
    invokeHelper('scan', { dir, kinds: ['queue', 'mandate'], now })

    expect(existsSync(queue)).toBe(false)
    expect(existsSync(mandate)).toBe(true)
  })
})

it.each([
  ['queue', 'queue-boundary.json', 'at', 7_200_000],
  ['mandate', 'engine-boundary.json', 'declaredAtMs', 28_800_000],
  ['cooldown', 'session-boundary-123456789abc.json', 'lastBlockedAt', 2_700_000],
] as const)('%s expires strictly after its default window at two clock origins', (kind, name, field, window) => {
  const { dir } = stateDir()
  for (const origin of [100_000_000, 200_000_000]) {
    const file = marker(dir, name, { [field]: origin, open: 1, next: 'next', sessionId: 'session' })
    expect(invokeHelper('one', { kind, file, now: origin + window - 1 })).toEqual({ expired: false, removed: false, error: undefined })
    expect(invokeHelper('one', { kind, file, now: origin + window })).toEqual({ expired: false, removed: false, error: undefined })
    expect(existsSync(file)).toBe(true)
    expect(invokeHelper('one', { kind, file, now: origin + window + 1 })).toEqual({ expired: true, removed: true, error: undefined })
    expect(existsSync(file)).toBe(false)
  }
})
