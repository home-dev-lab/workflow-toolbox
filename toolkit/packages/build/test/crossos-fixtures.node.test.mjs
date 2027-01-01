import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as url from 'node:url'
import { EventEmitter } from 'node:events'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { sourceFunctions } from '../../../test-support/source-functions.mjs'
import { pluginContext } from '../../../test-support/in-process-plugin.mjs'

const helper = name => new URL(`./helpers/${name}.ts`, import.meta.url)
const javascript = url => ts.transpileModule(fs.readFileSync(url, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText

test('quota entry resolution distinguishes Windows absolute paths from URL schemes', () => {
  const { quotaCli } = sourceFunctions(helper('private-quota-cli'), ['quotaCli'], {
    path: path.win32, url: {
      pathToFileURL: file => new URL(`file:///${file.replaceAll('\\', '/')}`),
      fileURLToPath: file => { assert.equal(file.protocol, 'file:'); return file.pathname.slice(1).replaceAll('/', '\\') },
    }, plugin: new URL('file:///C:/plugin/'), fakeProcess: () => ({}), clock: () => Date,
    fs: {}, crypto: {}, childAdapter: () => ({}), URL, AbortController,
    finishCli: (entry, _options, globals) => ({ entry, argv: globals.process.argv }),
  }, javascript(helper('private-quota-cli')))
  const absolute = quotaCli('C:\\fixture\\entry.mjs', {})
  assert.equal(absolute.entry.href, 'file:///C:/fixture/entry.mjs')
  assert.deepEqual([...absolute.argv], ['node', 'C:\\fixture\\entry.mjs'])
  assert.equal(quotaCli('wt-quota-watch.mjs', {}).entry.href, 'file:///C:/plugin/wt-quota-watch.mjs')
})

test('adoption preserves serialized functions for either host separator', () => {
  const file = new URL('../../../../plugin/bin/lib/host/adopted-script-shim.mjs', import.meta.url)
  const source = fs.readFileSync(file, 'utf8')
  const original = sourceFunctions(file, ['renderScriptShim'], { SCRIPT_SHIM_VERSION: 1 })
  for (const paths of [path.posix, path.win32]) {
    const fixture = paths.join(paths.sep, 'fixture', 'adopted-script-shim.mjs')
    const { compile } = sourceFunctions(helper('private-adopt-cli'), ['compile', 'importsAsVariables', 'preserveImports', 'preserveExit'], {
      fs: { readFileSync: () => source }, path: paths, url, ts, compiled: new Map(),
    }, javascript(helper('private-adopt-cli')))
    const code = compile(fixture)
    assert.ok(code.includes(original.renderScriptShim.toString()), 'serialized renderer function bytes must stay exact')
  }
})

test('receipt readiness follows injected events for absent, empty, ready and aborted writers', async () => {
  const file = helper('adopted-lane-waits')
  for (const state of ['absent', 'empty', 'ready', 'aborted']) {
    const controller = new AbortController()
    let content = state === 'absent' || state === 'aborted' ? undefined : state === 'ready' ? 'ready' : ''
    // The poller is held and never fires: only the injected events move this test.
    const pollers = new Set()
    const { waitForReceipt, receiptWatcher } = sourceFunctions(file, ['waitForReceipt', 'receiptWatcher'], {
      setInterval: (poll) => { pollers.add(poll); return poll }, clearInterval: (poll) => pollers.delete(poll),
      EventEmitter, dirname: path.dirname, CHILD_TIMEOUT_MS: 60_000, laneLogTail: () => 'fixture log',
      AbortSignal: { timeout: () => controller.signal },
      readFileSync: () => { if (content === undefined) throw new Error('missing'); return content },
    }, javascript(file))
    const events = receiptWatcher(), ready = waitForReceipt('/fixture/receipt', '/fixture', events.watchImpl)
    if (state === 'aborted') {
      controller.abort()
      await assert.rejects(ready, /the lane child never wrote .*; lane log tail: fixture log/)
    } else {
      if (state !== 'ready') { content = 'ready'; events.changed() }
      await ready
      assert.equal(content, 'ready')
    }
    assert.equal(pollers.size, 0, `${state}: the poller outlived the wait`)
  }
})

test('private filesystem contexts retain their host paths instead of virtualizing the drive', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crossos-context-'))
  try {
    const context = pluginContext({ realFilesystem: true, fs, cwd: root, env: { TMPDIR: root } })
    const paths = context.load('node:path')
    assert.equal(paths.join(root, 'state', 'marker.json'), path.join(root, 'state', 'marker.json'))
    assert.equal(paths.resolve('state'), path.resolve(root, 'state'))
    assert.equal(paths.basename(path.join(root, 'marker.json')), 'marker.json')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('runtime candidate path flavor follows the selected platform on every runner', () => {
  const file = new URL('../../smoke/src/runtimes.ts', import.meta.url)
  const { claudeBinCandidates } = sourceFunctions(file, ['claudeBinCandidates'], {
    join: path.join, posixPath: path.posix, win32Path: path.win32,
  }, javascript(file))
  assert.deepEqual([...claudeBinCandidates(undefined, 'linux', '/fixture/home').candidates],
    ['claude', '/fixture/home/.local/bin/claude'])
  assert.deepEqual([...claudeBinCandidates(undefined, 'win32', 'C:\\fixture\\home').candidates],
    ['claude', 'C:\\fixture\\home\\.local\\bin\\claude'])
})

test('wave snapshot capture keys match Git lookup keys on a Windows drive', () => {
  const file = helper('wave-facts-fixture'), entries = new Map()
  const { captureTree } = sourceFunctions(file, ['captureTree'], {
    path: path.win32, fixtureKey: value => value.replaceAll('\\', '/'),
    disk: { readdirSync: () => [{ name: 'queue.mjs', isSymbolicLink: () => false, isDirectory: () => false }],
      statSync: () => ({ mode: 0o600, mtimeMs: 0, ino: 1 }), readFileSync: () => Buffer.from('retryBudget') },
  }, javascript(file))
  captureTree('C:\\fixture\\app', entries)
  assert.deepEqual([...entries.keys()], ['C:/fixture/app/queue.mjs'])
})

test('journal native filesystem operations select the injected Windows platform', () => {
  const file = helper('private-journal')
  const { journalRuntime } = sourceFunctions(file, ['journalRuntime'], {
    path: path.win32, plugin: 'C:\\plugin', globalThis: { process: { platform: 'win32' } },
    journalModules: () => ({}), journalClock: () => Date,
    moduleSandbox: (_modules, globals) => ({ process: globals.process }), SharedArrayBuffer,
  }, javascript(file))
  assert.equal(journalRuntime({}, 'C:\\fixture').process.platform, 'win32')
})

test('park synthetic POSIX permissions do not depend on native Windows modes', () => {
  const file = helper('suite-lock-private-host')
  const { privatePosixFiles } = sourceFunctions(file, ['privatePosixFiles'], {
    fs: { statSync: () => ({ mode: 0o40777, isDirectory: () => true }),
      lstatSync: () => ({ mode: 0o100666, isDirectory: () => false }), chmodSync: () => {} },
  }, javascript(file))
  const files = privatePosixFiles()
  assert.equal(files.statSync('C:\\fixture').mode & 0o7777, 0o700)
  assert.equal(files.lstatSync('C:\\fixture\\key').mode & 0o7777, 0o600)
  files.chmodSync('C:\\fixture', 0o1700)
  assert.equal(files.statSync('C:\\fixture').mode & 0o7777, 0o1700)
})

test('wave Git clone decodes file URLs before resolving the repository', () => {
  const code = javascript(helper('wave-facts-git-fixture')).replace(/^import .*\n/gm, '').replace(/^export /gm, '')
  const fixtureKey = value => value.replaceAll('\\', '/')
  const WaveGit = runInNewContext(`${code}\n;WaveGit`, { Buffer, fixtureKey, join: path.join, fileURLToPath: url.fileURLToPath })
  const git = new WaveGit({ mkdirSync: () => {} }, new Map())
  const location = path.resolve('fixture space'), sha = 'a'.repeat(40)
  git.repos.set(fixtureKey(location), { head: sha, branches: new Map(), commits: new Map([[sha, { files: new Map() }]]) })
  git.clone(['clone', url.pathToFileURL(location).href, path.resolve('target')])
  assert.equal(git.repos.get(fixtureKey(path.resolve('target'))).head, sha)
})
