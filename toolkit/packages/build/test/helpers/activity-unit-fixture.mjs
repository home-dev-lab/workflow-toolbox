import assert from 'node:assert/strict'
import path from 'node:path'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import * as core from '../../../../../plugin/bin/lib/lane-activity-core.mjs'
import { inProcessCli } from './in-process-cli.mjs'
import { memoryFiles } from './memory-files.mjs'

const entry = new URL('../../../../../plugin/bin/wt-lane-activity.mjs', import.meta.url)
const log = readFileSync(new URL('../fixtures/lane-activity/real-log-tail.txt', import.meta.url), 'utf8')
const model = readFileSync(new URL('../fixtures/lane-activity/model.json', import.meta.url), 'utf8').trim()
export function activityFixture(paths = path) {
  const path = paths, files = memoryFiles(paths), stores = new Map()
  let serial = 0
  const directory = () => { const value = path.resolve(`/fixture/${++serial}`); files.mkdirSync(value, { recursive: true }); return value }
  const dataDir = ({ withStore = true, withLog = true, worktreePath }) => {
    const dir = directory()
    if (withStore) {
      files.writeFileSync(path.join(dir, 'opencode.db'), 'store')
      stores.set(path.join(dir, 'opencode.db'), [{ id: 'session', directory: worktreePath, model, tokens_input: 4016, tokens_output: 12, tokens_reasoning: 11, tokens_cache_read: 3584, tokens_cache_write: 0, time_updated: 1786130915755 }])
    }
    if (withLog) { files.mkdirSync(path.join(dir, 'log')); files.writeFileSync(path.join(dir, 'log/opencode.log'), log.replaceAll('/tmp/fixture-worktree', worktreePath)) }
    return dir
  }
  return { files, stores, directory, dataDir, alive: false, path }
}

export function activityResult(f, args, platform = 'linux', source) {
  const path = f.path
  class DatabaseSync {
    constructor(uri, options) {
      assert.equal(options.readOnly, true); assert.ok(uri.startsWith('file:')); assert.ok(uri.endsWith('?mode=ro'))
      this.file = uri.slice(5, -8)
      if (!f.stores.has(this.file)) throw new Error('file is not a database')
    }
    prepare(query) { assert.equal(query, 'select * from session where directory = ?'); return { all: worktree => f.stores.get(this.file).filter(row => row.directory === worktree) } }
    close() {}
  }
  const execFileSync = (command, argv, options) => {
    assert.equal(command, '/fixture/node'); assert.equal(JSON.stringify(options), '{"encoding":"utf8"}')
    const worktrees = args.flatMap((value, index) => value === '--worktree' ? [args[index + 1]] : [])
    const patternIndex = args.indexOf('--pattern')
    const pattern = patternIndex < 0 ? 'opencode' : args[patternIndex + 1]
    const expected = [path.join(path.dirname(fileURLToPath(entry)), 'wt-lane-probe.mjs'), ...worktrees.flatMap(value => ['--worktree', value]), '--pattern', pattern]
    assert.equal(JSON.stringify(argv), JSON.stringify(expected))
    return JSON.stringify({ cwdSupported: true, pidsSupported: true, worktrees: worktrees.map(worktree => ({ worktree, status: f.alive ? 'active' : 'idle' })) })
  }
  const result = inProcessCli(entry, { args, source, modules: {
    'node:child_process': { execFileSync }, 'node:fs': f.files, 'node:os': { homedir: () => '/fixture/home', platform: () => platform },
    'node:path': path, 'node:module': { createRequire: () => name => { assert.equal(name, 'node:sqlite'); return { DatabaseSync } } },
    'node:url': { fileURLToPath }, './lib/lane-activity-core.mjs': core, './lib/cli-help.mjs': { handleHelpFlag() {} },
  }, globals: { Date: class extends Date { static now() { return 1786130916000 } } } })
  return { exitCode: result.status, json: result.stdout ? JSON.parse(result.stdout) : {} }
}
