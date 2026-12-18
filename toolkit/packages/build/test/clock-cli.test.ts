import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import path, { join } from 'node:path'
import { afterAll, afterEach, beforeEach, expect, it } from 'vitest'
// @ts-expect-error isolated runtime host
import { runPlugin } from '../../../test-support/in-process-plugin.mjs'

const entry = (name: string) => new URL(`../../../../plugin/bin/${name}`, import.meta.url)
const fixtureRoot = fs.mkdtempSync(join(tmpdir(), 'clock-cli-'))
let root = fixtureRoot
beforeEach(() => { root = fs.mkdtempSync(join(fixtureRoot, 'case-')) })
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }) })
afterAll(() => { fs.rmSync(fixtureRoot, { recursive: true, force: true }) })
function run(name: string, options: Record<string, unknown> = {}) {
  return runPlugin(entry(name), { realFilesystem: true, fs, cwd: root,
    env: { HOME: root, CLAUDE_CONFIG_DIR: root, XDG_STATE_HOME: root, WT_GUARD_JOURNAL_DIR: join(root, 'journal'),
      CLAUDE_CODE_SESSION_ID: 'fixture-session' }, ...options })
}

it('the warning hook reads stdin and emits its complete warn-only event', () => {
  const result = run('wt-find-newermt-format-guard-hook.mjs', { input: JSON.stringify({
    hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'find . -newermt yesterday' },
  }) })
  expect(result.status).toBe(0)
  expect(JSON.parse(result.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse',
    additionalContext: expect.stringContaining('find -newermt "yesterday"') } })
})
// The marker name is the slug of the OS-resolved project path: POSIX keeps `/fixture/project`, Windows
// prefixes the current drive (`C:\fixture\project`). Each OS shape is injected through the path seam so
// both are exercised on every host, whatever the host's own resolver does.
const posixResolve = { ...path, resolve: (...parts: string[]) => path.posix.resolve('/', ...parts) }
const windowsResolve = { ...path, resolve: (...parts: string[]) => path.win32.resolve('C:\\', ...parts) }
it.each([
  ['POSIX', posixResolve, 'engine--fixture-project.json'],
  ['Windows', windowsResolve, 'engine-C--fixture-project.json'],
])('arming timestamps the marker and status reads the same marker (%s path shape)', (_os, pathSeam, markerName) => {
  const now = 1_800_000_000_000
  const args = ['--project', '/fixture/project']
  const armed = run('wt-autonomy-arm.mjs', { now, args, path: pathSeam })
  const marker = join(root, 'wt-queue-gate', markerName)
  expect(armed.status).toBe(0)
  expect(armed.stdout).toContain(`AUTONOMY MANDATE: armed — ${marker}`)
  expect(JSON.parse(fs.readFileSync(marker, 'utf8'))).toMatchObject({ sessionId: 'fixture-session', projectDir: '/fixture/project',
    declaredAtMs: now, declaredAt: new Date(now).toISOString() })
  expect(run('wt-autonomy-arm.mjs', { now, args: [...args, '--status'], path: pathSeam }).status).toBe(0)
})
it('the watcher emits the absent-mandate remedy after one explicit poll', () => {
  const result = run('wt-autonomy-watch.mjs', { args: ['--once', '--project', join(root, 'absent')] })
  expect(result.stdout).toContain('mandate=absent')
  expect(result.stdout).toContain('wt-autonomy-arm.mjs')
})
it('the scanner refuses a non-agent acknowledgement with exit 2', () => {
  const result = run('wt-delegate-wake-scan.mjs', { args: ['--session', join(root, 'session.jsonl'), '--ack', 'worker'] })
  expect(result.status).toBe(2)
  expect(result.stderr).toBe('wt-delegate-wake-scan: not a raw agent id: worker\n')
  expect(result.stdout).toBe('')
})
