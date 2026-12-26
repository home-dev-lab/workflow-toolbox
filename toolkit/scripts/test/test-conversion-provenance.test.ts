import assert from 'node:assert/strict'
import { test } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { classifySource, inventoryFor } from '../test-conversion/classify-dependencies.mjs'
const FS = 'filesystem-outside-temp'
const CLK = 'wall-clock'
const WAIT = 'fixed-wait'
const PROC = 'child-process'
const ENV = 'real-home-env'

function families(source: string, expected: string[], message?: string) {
  assert.deepEqual(classifySource(source).families, [...expected].sort(), message)
}

const cases: [string, string, string[]][] = [
  ['returned fixture object', `function fixture() { const root = mkdtempSync('case-'); return { file: join(root, 'data'), other: '/outside' } }
    const { file: source } = fixture(), alias = source; readFileSync(alias)`, []],
  ['returned native object', `function fixture() { return { file: process.env.INPUT } }
    const { file: source } = fixture(), alias = source; readFileSync(alias)`, [FS]],
  ['object property precision', `function fixture() { const root = mkdtempSync('case-'); return { file: join(root, 'data'), other: '/outside' } }
    const f = fixture(); readFileSync(f.other)`, [FS]],
  ['comma fixture fs', `import { unitHost } from './helpers/unit-host.mjs';
    const host = unitHost(), fs = host.fs; fs.writeFileSync('/fixture/data', 'x')`, []],
  ['comma native fs', `const a = 1, fs = require('node:fs'); fs.writeFileSync('/outside', 'x')`, [FS]],
  ['comma native import fs', `import native from 'node:fs'; const a = 1, fs = native; fs.readFileSync('/outside')`, [FS]],
  ['host returned fs', `import { unitHost } from './helpers/unit-host.mjs';
    const unit = await unitHost(), { fs } = unit; fs.mkdirSync('/fixture')`, []],
  ['host returned native fs', `import fs from 'node:fs'; function fixture() { return { fs } }
    const unit = fixture(), { fs: io } = unit; io.mkdirSync('/outside')`, [FS]],
  ['fixture clock aliases', `import { unitHost } from './helpers/unit-host.mjs';
    const host = unitHost(), Date = host.context.Date, delay = host.context.setTimeout; Date.now(); delay(12); host.context.setTimeout(done, 12)`, []],
  ['native beside fixture clock', `import { unitHost } from './helpers/unit-host.mjs';
    const host = unitHost(), clock = host.context.Date; clock.now(); Date.now(); setTimeout(done, 12)`, [CLK, WAIT]],
  ['native clock aliases', `const host = globalThis, Date = host.Date, delay = host.setTimeout; Date.now(); delay(done, 12)`, [CLK, WAIT]],
  ['fixture timer object', `function fakeTimers() { return { setTimeout(fn, ms) { return { fn, ms } } } }
    const calls = [], timers = fakeTimers(); timers.setTimeout(done, 12)`, []],
  ['native timer object', `const calls = [], timers = require('node:timers'); timers.setTimeout(done, 12)`, [CLK, WAIT]],
  ['fixture delay import', `import { unitHost } from './helpers/unit-host.mjs'; const host = unitHost(); host.context.setTimeout(done, 12)`, []],
  ['native delay import', `import { setTimeout as delay } from 'node:timers/promises'; delay(60)`, [CLK, WAIT]],
  ['fixture process destructuring', `import { unitHost } from './helpers/unit-host.mjs';
    const host = unitHost(), { process } = host; const home = process.env.HOME`, []],
  ['native process destructuring', `const host = { process: require('node:process') }, { process } = host;
    const home = process.env.HOME`, [ENV]],
  ['fixture process scoped', `import { unitHost } from './helpers/unit-host.mjs';
    function fixture() { const { process } = unitHost(); return process.env.HOME }
    const home = process.env.HOME`, [ENV]],
  ['comma recorder spawn', `function execution() { const deps = { spawn() { return new EventEmitter() } }; return { deps } }
    const f = execution(), spawn = f.deps.spawn; spawn('tool')`, []],
  ['comma native spawn', `const f = { deps: require('node:child_process') }, spawn = f.deps.spawn; spawn(process.execPath)`, [PROC]],
  ['policy connect', `import { connect } from './lib/policy.mjs'; connect(options); Date.now()`, [CLK]],
  ['native connect', `import { connect } from 'node:net'; connect(1234)`, ['network']],
  ['native connect alias', `import net from 'node:net'; const policy = {}, connect = net.connect; connect(1234)`, ['network']],
  ['controlled callback', `import { unitCheck } from './helpers/unit-host.mjs';
    import { spawn } from 'node:child_process';
    unitCheck(() => { Date.now(); spawn('tool'); const home = process.env.HOME })`, []],
  ['native outside controlled callback', `import { unitCheck } from './helpers/unit-host.mjs';
    unitCheck(() => Date.now()); Date.now()`, [CLK]],
  ['controlled test wrapper', `import { unitCheck } from './helpers/unit-host.mjs';
    const test = (name, options, fn) => typeof options === 'function'
      ? nodeTest(name, t => unitCheck(options, t)) : nodeTest(name, options, t => unitCheck(fn, t));
    test('fixture', () => { Date.now(); writeFileSync('/fixture/data', 'x') })`, []],
  ['native beside test wrapper', `import { unitCheck } from './helpers/unit-host.mjs';
    const test = (name, fn) => nodeTest(name, t => unitCheck(fn, t));
    test('fixture', () => Date.now()); nodeTest('native', () => Date.now())`, [CLK]],
  ['nested fixture builtins', `import { unitHost } from './helpers/unit-host.mjs';
    const host = unitHost(); host.context.performance.now(); host.process.env.HOME`, []],
  ['nested native builtins', `const host = { modules: { 'node:os': require('node:os') } };
    host.modules['node:os'].${'homedir'}()`, [ENV]],
  ['fixture exports', `import { Date, process, files } from './helpers/hook-unit-host.mjs';
    Date.now(); process.env.HOME = '/fixture'; files.readFileSync('/fixture/data')`, []],
  ['controlled helper mixed callers', `import { unitCheck } from './helpers/unit-host.mjs';
    function read() { return Date.now() } unitCheck(() => read()); read()`, [CLK]],
  ['controlled callback retains network', `import { unitCheck } from './helpers/unit-host.mjs';
    import { createServer } from 'node:http'; unitCheck(() => createServer())`, ['network']],
  ['controlled nested callback', `import { unitCheck } from './helpers/unit-host.mjs';
    unitCheck(() => ['data'].map(file => readFileSync(file)))`, []],
  ['arbitrary environment override', `const source = process.env.SOURCE || join(import.meta.dirname, 'source.mjs'); readFileSync(source)`, [FS]],
]

for (const [name, source, expected] of cases) {
  test(`provenance: ${name}`, () => families(source, expected, `${name}: exact dependency families`))
}

// macOS hands out temp dirs under /var, a symlink to /private/var: the checkout root the inventory
// receives and the canonical path the OS reports for its files differ. Both layouts must classify alike.
const layouts = [['direct', false], ['behind a symlink', true]] as const

function linkedDirectory(base: string, name: string, target: string) {
  fs.symlinkSync(target, path.join(base, name), 'junction')
  return path.join(base, name)
}

function inventoryRoot(base: string, throughLink: boolean) {
  if (!throughLink) return base
  fs.mkdirSync(path.join(base, 'real'))
  return linkedDirectory(base, 'link', path.join(base, 'real'))
}

test.each(layouts)('relative imported returns follow source rather than helper names (%s)', (_layout, throughLink) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'classifier-provenance-'))
  const root = inventoryRoot(base, throughLink)
  try {
    fs.mkdirSync(path.join(root, 'toolkit'))
    fs.writeFileSync(path.join(root, 'toolkit/producer.ts'), `import { resolve } from 'node:path';
      export function publish(dir) { const file = resolve(dir, 'data'); return { file } }
      export function unrelated(dir) { return { file: process.env.INPUT } }`)
    fs.writeFileSync(path.join(root, 'toolkit/paths.test.ts'), `import { publish, unrelated } from './producer.js';
      const root = mkdtempSync('case-'), { file } = publish(root); readFileSync(file);
      const other = unrelated(root); readFileSync(other.file)`)
    const row = inventoryFor(root)[0]
    assert.deepEqual(row.families, [FS])
    assert.deepEqual(row.evidence.map(item => item.line), [3], 'only the unknown imported return remains FS evidence')
  } finally { fs.rmSync(base, { recursive: true, force: true }) }
})

test('a helper directory that links outside the checkout is never summarized', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'classifier-provenance-'))
  try {
    const root = path.join(base, 'checkout'), outside = path.join(base, 'outside')
    fs.mkdirSync(path.join(root, 'toolkit'), { recursive: true }); fs.mkdirSync(outside)
    fs.writeFileSync(path.join(outside, 'producer.ts'), `import { resolve } from 'node:path';
      export function publish(dir) { const file = resolve(dir, 'data'); return { file } }`)
    linkedDirectory(path.join(root, 'toolkit'), 'test', outside)
    fs.writeFileSync(path.join(root, 'toolkit/paths.test.ts'), `import { publish } from './test/producer.js';
      const root = mkdtempSync('case-'), { file } = publish(root); readFileSync(file)`)
    const row = inventoryFor(root)[0]
    assert.deepEqual(row.families, [FS])
    assert.deepEqual(row.evidence.map(item => item.line), [2], 'an escaping helper stays unknown FS evidence')
  } finally { fs.rmSync(base, { recursive: true, force: true }) }
})

// The upstream repository-file witnesses are represented by portable inline shapes.
const portableWitnesses: [string, string, string[]][] = [
  ['native scheduler', `spawn('tool', [], {env: process.env}); Date.now(); fetch('/api')`, [PROC, 'external-binary', ENV, CLK, 'network']],
  ['native coverage child', `spawn('tool'); setTimeout(done, 20)`, [PROC, 'external-binary', CLK, WAIT]],
  ['native command handoff', `execFile('tool'); setTimeout(done, 20)`, [PROC, 'external-binary', CLK, WAIT]],
  ['native api', `fetch('/api')`, ['network']],
  ['fixture overlap direct', `import {unitHost} from './helpers/unit-host.mjs'; const fs = unitHost().fs; fs.statSync('/fixture')`, []],
  ['fixture overlap alias', `import {unitHost} from './helpers/unit-host.mjs'; const a = 1, fs = unitHost().fs; fs.readFileSync('/fixture')`, []],
  ['fixture backup process', `import {process} from './helpers/hook-unit-host.mjs'; process.env.HOME`, []],
  ['fixture backup alias', `import {unitHost} from './helpers/unit-host.mjs'; const {process} = unitHost(); process.env.HOME`, []],
  ['fixture worker', `import {spawnSync,process,Date,files} from './helpers/hook-unit-host.mjs'; spawnSync('/node',[],{env:process.env}); Date.now(); files.statSync('/fixture')`, []],
  ['fixture server clock', `vi.useFakeTimers(); Date.now(); setTimeout(done,20)`, []],
  ['fixture dispatch clock', `import {fixedDate} from './helpers/unit-host-clock.mjs'; const Date = fixedDate(()=>42); Date.now()`, []],
  ['fixture preflight io', `const root = mkdtempSync('case-'); readFileSync(join(root,'data'))`, []],
  ['fixture lockwait', `vi.useFakeTimers(); setTimeout(done,20)`, []],
  ['fixture perfile', `vi.useFakeTimers(); performance.now()`, []],
  ['fixture hook cleanup', `beforeEach(()=>vi.useFakeTimers()); afterEach(()=>vi.useRealTimers()); it('clock',()=>Date.now())`, []],
  ['fixture conversion clock', `import {Date} from './helpers/hook-unit-host.mjs'; Date.now()`, []],
  ['fixture account policy', `import {connect} from './policy.mjs'; connect({})`, []],
  ['fixture gate policy', `function connect() {return {}}; connect()`, []],
  ['fixture config', `readFileSync(new URL('./config.json',import.meta.url))`, []],
  ['fixture census read', `readFileSync(join(__dirname,'table.json'))`, []],
  ['fixture census loop', `for(const file of readdirSync(__dirname)) readFileSync(join(__dirname,file))`, []],
  ['fixture purge local', `const root=tmpdir(); rmSync(join(root,'data'))`, []],
  ['fixture purge transport', `const root=mkdtempSync('case-'); writeFileSync(join(root,'data'),'x')`, []],
  ['fixture purge runner', `function spawn() {return {status:0}}; spawn('tool')`, []],
  ['fixture tombstone', `const root=mkdtempSync('case-'); unlinkSync(join(root,'data'))`, []],
  ['fixture timeout recorder', `const runner={spawn(){return {}}}; const spawn=runner.spawn; spawn('tool')`, []],
  ['fixture conversion fs', `import {memoryFiles} from './helpers/unit-memory-files.mjs'; const fs=memoryFiles(()=>42); fs.readFileSync('/fixture')`, []],
  ['fixture journal', `import {Date,files,process} from './helpers/hook-unit-host.mjs'; Date.now(); files.mkdirSync('/fixture'); process.env.HOME`, []],
  ['fixture project', `vi.useFakeTimers(); Date.now(); setTimeout(done,10)`, []],
  ['fixture remote command', `const root=tmpdir(); readFileSync(root)`, []],
  ['fixture unit host', `import {unitHost} from './helpers/unit-host.mjs'; const host=unitHost(); host.context.Date.now(); host.fs.statSync('/fixture'); host.process.env.HOME`, []],
  ['fixture lane bindings', `import {process,files,Date} from './helpers/hook-unit-host.mjs'; files.readFileSync('/fixture'); Date.now(); process.env.HOME`, []],
  ['fixture module sandbox', `moduleSandbox({'node:child_process':{spawn:()=>Date.now()}},{})`, []],
]

for (const [name, source, expected] of portableWitnesses) {
  test(`portable witness: ${name}`, () => families(source, expected, name))
}
