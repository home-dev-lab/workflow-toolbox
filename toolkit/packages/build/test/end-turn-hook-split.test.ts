import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { moduleSandbox } from './helpers/module-sandbox.js'

const root = resolve(import.meta.dirname, '../../../..')
const hooks = [
  ['wt-lesson-harvest-hook.mjs', 'lesson-harvest-before.txt'],
  ['wt-queue-not-empty-gate-hook.mjs', 'queue-gate-before.txt'],
] as const
const payloads = [null, {}, { agent_id: 'worker' }, { stop_hook_active: true },
  { cwd: '/project', session_id: 'session', transcript_path: '/transcript' },
  { cwd: '/project', session_id: 'session', transcript_path: '/transcript', background_tasks: [{ status: 'running' }] }]

function execute(name: string, source: string, payload: unknown, variant: number) {
  const calls: unknown[] = []
  const record = (name: string, value: unknown = undefined) => (...args: unknown[]) => {
    calls.push(JSON.parse(JSON.stringify([name, ...args], (_key, arg) => typeof arg === 'function' ? '<callback>' : arg)))
    return value
  }
  const fs = {
    existsSync: record('exists', variant !== 0), realpathSync: record('realpath', '/project'),
    statSync: record('stat', { mtimeMs: 1 }), readdirSync: record('readdir', []),
    readFileSync: record('read', snapshotText(variant)),
    mkdirSync: record('mkdir'), writeFileSync: record('write'),
  }
  const process = { env: { WT_LESSON_HARVEST_DIRS: '/reports', WT_LESSON_HARVEST_STATE: '/state', WT_QUEUE_GATE_DIR: '/queue' },
    cwd: record('cwd', '/project'), platform: 'linux', stdin: {}, stdout: { write: record('stdout') } }
  const modules = hookModules(record, variant)
  const sandbox = moduleSandbox({ ...modules, 'node:fs': fs,
    'node:os': { homedir: record('home', '/home/fixture') },
    './lib/host/read-hook-payload.mjs': { readHookPayload: record('payload', payload) },
    './lib/natural-exit.mjs': { naturalExit: record('exit') },
  }, { process, Date: { now: record('now', 1000) } },
  (file) => file.endsWith(name) ? source.replace('await readHookPayload', 'readHookPayload') : readFileSync(file, 'utf8'))
  let error: string | undefined
  try { sandbox.load(resolve(root, 'plugin/bin', name)) } catch (caught) { error = String(caught) }
  return { calls, error }
}

type Recorder = (name: string, value?: unknown) => (...args: unknown[]) => unknown
function hookModules(record: Recorder, variant: number) {
  return {
    './lib/plugin-data-dir.mjs': { pluginName: record('plugin', 'fixture'), resolvePluginDataDir: record('data', { dir: '/state' }) },
    '../skills/lesson-harvest/scripts/harvest-lessons.mjs': { harvest: record('harvest', { hasLessons: true, items: ['lesson'] }) },
    './lib/host/stop-scan-files.mjs': { loadScanState: record('load', {}) },
    './lib/stop-scan.mjs': { projectScan: scanFixture(record, variant), mergeShownReports: record('merge'), lessonNotice: record('notice', variant !== 5), decisionActivity: record('decision', 'idle'), STOP_SCAN_BUDGET_MS: 50 },
    './lib/queue-snapshot-path.mjs': { queueSnapshotSlug: record('slug', 'project'), queueSnapshotFileName: record('filename', 'queue-project.json'), resolveQueueSnapshotPath: record('snapshot', null) },
    './lib/guard-journal.mjs': { recordGuardEvent: record('journal') },
    './lib/lane-live-scan.mjs': { ACTIVITY_WINDOW_MIN: 3, registeredWorktrees: record('trees', { status: 'known' }), suiteUmbrellaWorktrees: record('umbrella', { status: 'known' }), scanLiveLaneProcesses: record('processes', { status: 'known', processes: [] }) },
    './lib/stop-activity-scan.mjs': { stopActivityScan: record('activity', variant === 2 ? 'recent' : 'idle') },
    './lib/queue-gate-marker-expiry.mjs': { expireMarker: record('expire'), expireOwnedMarkers: record('expireOwned') },
    './lib/queue-snapshot-contract.mjs': { parseQueueSnapshot: record('parse', queueValue(variant)) },
    './lib/proposal-age.mjs': { positiveMilliseconds: record('milliseconds', 1000), proposalAge: record('proposal', { usable: true }) },
  }
}

function scanFixture(record: Recorder, variant: number) {
  return (file: string, options: { visit: (file: string, entry: unknown) => void }) => {
    record('scan')(file, options)
    if (variant >= 3) options.visit('/reports/report.md', { file: true, name: 'report.md' })
    return { complete: variant !== 4 }
  }
}

function snapshotText(variant: number) {
  if (variant === 6) return '{'
  if (variant === 7) return JSON.stringify({ workPossible: false, workBlockedUntil: 2000 })
  if (variant === 8) return JSON.stringify({ lastBlockedAt: 1000 })
  return JSON.stringify({ open: 2, at: 1000, next: 'synthetic task' })
}

function queueValue(variant: number) {
  if (variant === 9) return { kind: 'unknown', reason: 'stale queue snapshot' }
  if (variant === 10) return { kind: 'unknown', reason: 'malformed queue snapshot' }
  if (variant >= 11) return { kind: 'known', startable: variant === 11 ? 0 : 2,
    next: 'synthetic task', awaitingOwner: 1, unclassified: 1, at: 1000 }
  return { kind: 'legacy', open: variant === 1 ? 0 : 2, next: 'synthetic task', at: 1000 }
}

describe('end-of-turn split preserves the original execution trace', () => {
  for (const [name, fixture] of hooks) {
    it(`${name}: output, errors and ordered host effects agree`, () => {
      const before = readFileSync(resolve(import.meta.dirname, 'fixtures', fixture), 'utf8')
      const after = readFileSync(resolve(root, 'plugin/bin', name), 'utf8')
      for (const payload of payloads) {
        for (let variant = 0; variant < 13; variant++) {
          const result = execute(name, after, payload, variant)
          expect(result.error).toBeUndefined()
          expect(result).toEqual(execute(name, before, payload, variant))
        }
      }
    })
  }
})
