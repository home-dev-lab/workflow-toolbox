import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as url from 'node:url'
import { EventEmitter } from 'node:events'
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
  const file = new URL('./adopted-wt-lane-consent-parity.test.ts', import.meta.url)
  for (const state of ['absent', 'empty', 'ready', 'aborted']) {
    const controller = new AbortController()
    let content = state === 'absent' || state === 'aborted' ? undefined : state === 'ready' ? 'ready' : ''
    const { waitForReceipt, receiptWatcher } = sourceFunctions(file, ['waitForReceipt', 'receiptWatcher'], {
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
