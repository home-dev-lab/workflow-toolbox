import { replayGuardDelivery } from './helpers/guard-delivery-fixture.js'
import { createHash } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'

const GUARDS = ['right-sized-spawn', 'plugin-release-record', 'concurrent-test', 'grounding-pre-send', 'release-push-evidence']
const DELIVERING = new Set(['plugin-release-record', 'release-push-evidence'])
const MAIN_BYTES: Record<string, string> = {
  'right-sized-spawn': '706b7d6b3d2cf1e49c20a8a3fa2bb0ce334d140890856c55c0fe6bbf11060873',
  'plugin-release-record': '8cfd97dbd8e5f84b6b7fda900fd6d2810527e3f8f913b2a179706294f113e6ff',
  'concurrent-test': '87cd5252f6eca7231c2e2249b7a01fd1240c5f1f5f4b031ec414598c18b51e36',
  'grounding-pre-send': '1b6ef6bb5335ec1ca129b8a3cdd78486ca37e2332ae8cdb6f547cfdb2821aaf6',
  'release-push-evidence': 'd8253355d5f4aeef2a5e95c8ace0d0b73e2a1401f4673f1f3aacde3c578faeff',
}
interface Replay { guard: string; actor: string; status: number; stdout: string; stderr: string; journal: string }
const enforced: Replay[] = []
const observed: Replay[] = []

function replay(mode: string, guard: string): Replay[] {
  return replayGuardDelivery(mode, guard)
}

describe('complete guard entries: delegate denials and journal truth', () => {
  describe.each(GUARDS)('%s replay', (selected) => {
  beforeAll(() => { enforced.push(...replay('enforce', selected)) })

  it.each([selected])('%s delivers a deny only under its explicit delegate policy', (guard) => {
    const row = enforced.find((row) => row.guard === guard && row.actor === 'delegate')!
    expect(row.status).toBe(0)
    expect(row.stderr).toBe('')
    const record = JSON.parse(row.journal) as { decision: string; class: string }
    expect(record.decision).toBe(DELIVERING.has(guard) ? 'blocked' : 'silent')
    if (DELIVERING.has(guard)) {
      expect(JSON.parse(row.stdout).hookSpecificOutput.permissionDecision).toBe('deny')
    } else {
      expect(row.stdout).toBe('')
      expect(row.journal).not.toContain('"decision":"blocked"')
    }
    if (guard === 'grounding-pre-send') expect(record.class).toBe('would-refuse')
  })

  it.each([selected])('%s preserves the pristine main-session stdout bytes', (guard) => {
    const row = enforced.find((row) => row.guard === guard && row.actor === 'main')!
    expect(row.status).toBe(0)
    expect(row.stderr).toBe('')
    const stdout = row.stdout
    expect(createHash('sha256').update(stdout).digest('hex')).toBe(MAIN_BYTES[guard])
    expect(JSON.parse(row.journal).decision).toBe('blocked')
  })
  })
})

describe('complete guard entries: observe mode keeps journal decisions truthful', () => {
  describe.each(GUARDS)('%s replay', (selected) => {
  beforeAll(() => { observed.push(...replay('observe', selected)) })

  it.each([selected])('%s journals muted delegate denials as silent in observe mode', (guard) => {
    const row = observed.find((row) => row.guard === guard && row.actor === 'delegate')!
    expect(row.status).toBe(0)
    expect(row.stdout).toBe('')
    expect(JSON.parse(row.journal).decision).toBe('silent')
  })

  it.each([selected].filter((guard) => guard !== 'right-sized-spawn'))('%s keeps muted main-session refusals silent in stdout and journal', (guard) => {
    const row = observed.find((row) => row.guard === guard && row.actor === 'main')!
    expect(row.status).toBe(0)
    expect(row.stdout).toBe('')
    expect(JSON.parse(row.journal).decision).toBe('silent')
  })

  if (selected === 'right-sized-spawn') it('preserves the existing main-session spawn refusal even in observe mode', () => {
    const main = observed.find((row) => row.guard === 'right-sized-spawn' && row.actor === 'main')!
    expect(main.stdout).toBe(enforced.find((row) => row.guard === 'right-sized-spawn' && row.actor === 'main')!.stdout)
    expect(JSON.parse(main.journal).decision).toBe('blocked')
  })
  })
})
