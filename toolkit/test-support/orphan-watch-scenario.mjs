import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { runInNewContext } from 'node:vm'

const SOURCE = new URL('../../plugin/bin/wt-lane-orphan-watch.mjs', import.meta.url)

function watcherDependencies(outcomes, calls, write) {
  let sweep = 0
  return { fields: {
    terminateWatchers() {
      calls.push(['detect', sweep])
      const code = outcomes[sweep++]
      if (code === null) return { status: 'known', orphans: [], reports: [], killed: [] }
      return { status: 'unavailable', orphans: [], reports: [], killed: [], retryable: code !== 'missing',
        reason: code === 'missing' ? 'watcher orphan detection unavailable on this platform: /proc required'
          : `watcher orphan detection /proc read failed: ${code}; will retry` }
    },
    stagingLaneDirs: () => [], registeredWorktrees: () => ({ status: 'known', worktrees: [] }),
    suiteUmbrellaWorktrees: () => ({ status: 'known', worktrees: [] }),
    createWatcherRecordReader: () => ({ read: () => [] }),
    createLaneExitNotices: () => () => calls.push(['exit-notices']),
    laneDescendantPids: () => [], ownedOpencodePids: () => [], ancestorPids: () => [],
    reportUnattributed: ({ processes }) => assert.equal(processes.length, 0),
    listBrokers: () => ({ supported: false }), idleHelperEvents: () => [],
    resolveWorkflowToolboxOption: orphanWatchOption,
    resolvePluginDataDir: () => ({ dir: '/data' }),
    writeLauncherLine: (message) => write(`${message}\n`), hostAdapter: {},
    readFileSync(file, encoding) { assert.equal(file, '/helpers'); assert.equal(encoding, 'utf8'); return '[]' },
  } }
}

export async function runWatcherScenario(outcomes, source = readFileSync(SOURCE, 'utf8')) {
  const calls = []
  let stdout = '', stderr = ''
  const dependencies = watcherDependencies(outcomes, calls, (text) => { stdout += text })
  const process = { pid: 42, cwd: () => '/project',
    argv: ['node', 'watcher', '--project', '/project'],
    env: { WT_LANE_WATCH_TEST_HELPERS: '/helpers', WT_LANE_WATCH_TEST_MAX_SWEEPS: String(outcomes.length) },
    stdout: { write: (text) => { stdout += text } }, stderr: { write: (text) => { stderr += text } } }
  const context = { process, URL, path: path.posix, ...dependencies.fields,
    fileURLToPath: () => '/control', setImmediate: (callback) => { calls.push(['yield']); queueMicrotask(callback) } }
  const script = source.replace(/^import .*\n/gm, '').replaceAll('import.meta.url', '"file:///watcher"')
  const completion = runInNewContext(script.replace('main().then', 'globalThis.completion = main().then') + '\nglobalThis.completion', context)
  await completion
  return { status: process.exitCode, stdout, stderr, calls }
}
import { orphanWatchOption } from './orphan-watch-options.mjs'
