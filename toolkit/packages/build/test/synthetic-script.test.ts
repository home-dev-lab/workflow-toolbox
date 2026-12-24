import { expect, it } from 'vitest'
import * as files from '../../../test-support/memory-files.js'
import { execFileSync, scheduleScriptEvent } from '../../../test-support/synchronous-script.js'
import { fileURLToPath } from 'node:url'
import { posix as path } from 'node:path'
const { join } = path

it('rejects publication into an absent parent rather than inventing directories', () => {
  expect(() => files.writeFileSync('/absent-parent/file', 'data')).toThrow('ENOENT')
})

it('retains distinct file contents and mtimes, and snapshots an open descriptor', () => {
  const root = files.mkdtempSync('/scratch/snapshot-')
  files.writeFileSync(root + '/one', 'first')
  files.writeFileSync(root + '/two', 'second')
  files.utimesSync(root + '/one', 1, 1)
  files.utimesSync(root + '/two', 2, 2)
  const fd = files.openSync(root + '/one', 'r')
  files.writeFileSync(root + '/replacement', 'replacement')
  files.renameSync(root + '/replacement', root + '/one')
  expect(files.readFileSync(fd, 'utf8')).toBe('first')
  expect(files.fstatSync(fd).mtimeMs).toBe(1000)
  expect(files.readFileSync(root + '/two', 'utf8')).toBe('second')
  expect(files.statSync(root + '/two').mtimeMs).toBe(2000)
  files.closeSync(fd)
})

it('keeps the pairing retry initial read and late publication observably distinct', () => {
  const root = files.mkdtempSync('/scratch/retry-')
  const directory = root + '/session/subagents'
  files.mkdirSync(directory, { recursive: true })
  files.writeFileSync(directory + '/agent-observed.meta.json', '{"observerTaskId":"watcher"}')
  const script = fileURLToPath(new URL('../../../../plugin/bin/wt-check-observer-pairing.mjs', import.meta.url))
  scheduleScriptEvent(() => files.writeFileSync(directory + '/agent-watcher.meta.json', '{"isObserver":true}'), 150)
  expect(files.existsSync(directory + '/agent-watcher.meta.json')).toBe(false)
  const output = execFileSync(process.execPath, [script, '--subagents-dir', directory, '--agent-id', 'observed', '--retry-ms', '1500', '--retry-interval-ms', '50'], { encoding: 'utf8' })
  expect(JSON.parse(output)).toEqual({ status: 'pass', matchedBy: 'id', attachedBy: 'observerTaskId',
    reason: 'observerTaskId field present and resolves to an isObserver:true sibling — resolved during the bounded retry window',
    observerFile: join(directory, 'agent-watcher.meta.json'), malformed: [] })
  expect(files.readFileSync(directory + '/agent-watcher.meta.json', 'utf8')).toBe('{"isObserver":true}')
})
