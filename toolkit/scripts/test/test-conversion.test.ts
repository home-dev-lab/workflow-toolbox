import assert from 'node:assert/strict'
import { test } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { atomicWrite, classifySource, maskSource, runInventory } from '../test-conversion/classify-dependencies.mjs'
const fixtureRoot = new URL('../test-conversion/fixtures/', import.meta.url)
const witnesses = [
  'agent-template-flat-roster-content', 'agent-template-home-paths', 'agent-template-observe-subagents',
  'agent-template-readonly-critic-channel-content', 'artifact-server-monitor', 'artifact-server-stop',
  'at-act-ride-along', 'bundle', 'claude-config-isolation', 'crossos-evidence',
  'deep-grounding', 'delegation-ladder-revival-content', 'lane-queue-deadline',
]

function expectFamilies(source: string, expected: string[], message?: string) {
  const row = classifySource(source)
  assert.deepEqual(row.families, [...expected].sort(), message)
  assert.equal(row.verdict, expected.length ? 'convert' : 'clean', message)
  return row
}

for (const name of witnesses) {
  test(`witness: ${name}`, () => {
    const source = fs.readFileSync(new URL(`${name}.test.ts.txt`, fixtureRoot), 'utf8')
    expectFamilies(source, name === 'lane-queue-deadline' ? ['child-process'] : [], `${name} dependency boundary`)
  })
}

const exclusions: [string, string][] = [
  ['comments', '// spawnSync("binary"); Date.now(); readFileSync("outside")\n/* process.env.HOME\nsetTimeout(done, 50) */'],
  ['strings', 'const source = "spawnSync(\\"binary\\"); Date.now(); process.env.HOME"'],
  ['templates', 'const source = `spawnSync("binary")\n${"Date.now()"}\nreadFileSync("outside")`'],
  ['regexes', 'const pattern = /spawnSync\("binary"\)|Date.now\(\)|process.env.HOME/g'],
  ['imports', 'import { spawnSync, readFileSync } from "node:child_process"\nexport { readFile } from "node:fs"'],
  ['mock', 'vi.mock("module", () => { spawnSync("binary"); return { now: Date.now() } })'],
  ['doMock', 'vi.doMock("module", function () { readFileSync("outside"); return {} })'],
  ['hoisted', 'const doubles = vi.hoisted(() => ({ now: Date.now(), child: spawnSync("binary") }))'],
  ['module doubles', 'moduleSandbox({ "node:fs": { readFile: () => readFileSync("outside") } }, {})'],
  ['repository dirname', 'readFileSync(join(import.meta.dirname, "fixture.json"))'],
  ['repository URL', 'readFileSync(new URL("fixture.json", import.meta.url))'],
  ['repository __dirname', 'readdirSync(__dirname)'],
  ['repository constants', 'const REPO = fileURLToPath(new URL("../", import.meta.url))\nconst DATA = join(REPO, "data")\nstatSync(DATA)'],
  ['temporary writes', 'const root = mkdtempSync(join(tmpdir(), "case-"))\nwriteFileSync(join(root, "file"), "data")'],
  ['temporary reads', 'const root = join(tmpdir(), "case")\nreadFileSync(join(root, "file"))'],
  ['async temporary directory', 'const root = await mkdtemp(join(tmpdir(), "case-"))\nawait writeFile(join(root, "file"), "content")'],
  ['environment switch', 'const source = process.env.SOURCE_OVERRIDE'],
  ['fixture bindings', 'import { spawnSync, process, files } from "./helpers/grounding-unit-fixture.js"\nconst { writeFileSync } = files\nspawnSync(process.execPath, [], {env: process.env}); writeFileSync("fixture", "x")'],
  ['memory filesystem', 'const { fs } = memoryFiles()\nfs.mkdirSync("fixture"); fs.readFileSync("fixture")'],
  ['fake clock', 'vi.useFakeTimers()\nDate.now(); setTimeout(done, 50)'],
  ['regex exec', 'const pattern = /spawnSync/; pattern.exec(source)'],
]

for (const [name, source] of exclusions) {
  test(`exclusion: ${name}`, () => expectFamilies(source, [], `${name} must not be dependency evidence`))
}

const counted: [string, string, string[]][] = [
  ['binary spawn', 'spawnSync("tmux", [])', ['child-process', 'external-binary']],
  ['node child', 'spawnSync(process.execPath, [])', ['child-process']],
  ['child alias', 'import {spawnSync as launch} from "node:child_process"\nlaunch(process.execPath, [])', ['child-process']],
  ['child namespace', 'import * as cp from "node:child_process"\ncp.spawn(process.execPath, [])', ['child-process']],
  ['git command', 'execFileSync("git", ["status"])', ['child-process', 'external-binary', 'git-repo']],
  ['environment child', 'spawnSync(process.execPath, [], { env: { ...process.env } })', ['child-process', 'real-home-env']],
  ['environment alias', 'const env = {...process.env}\nspawnSync(process.execPath, [], {env})', ['child-process', 'real-home-env']],
  ['home', 'const home = process.env.HOME', ['real-home-env']],
  ['Windows home', 'const home = process.env["USERPROFILE"]', ['real-home-env']],
  ['XDG home', 'const home = process.env.XDG_CONFIG_HOME', ['real-home-env']],
  ['homedir', 'homedir' + '()', ['real-home-env']],
  ['outside write', 'writeFileSync("/outside/file", "content")', ['filesystem-outside-temp']],
  ['outside read', 'readFileSync("/outside/file")', ['filesystem-outside-temp']],
  ['absolute URL', 'readFileSync(new URL("file:///outside/file", import.meta.url))', ['filesystem-outside-temp']],
  ['repository write', 'writeFileSync(join(__dirname, "file"), "content")', ['filesystem-outside-temp']],
  ['unknown IO beside temp', 'const root = mkdtempSync("prefix")\nwriteFileSync(other, "content")', ['filesystem-outside-temp']],
  ['wall clock', 'Date.now()', ['wall-clock']],
  ['new date', 'new Date()', ['wall-clock']],
  ['performance', 'performance.now()', ['wall-clock']],
  ['fixed wait', 'setTimeout(done, 100)', ['wall-clock', 'fixed-wait']],
  ['atomic wait', 'Atomics.wait(array, 0, 0, 100)', ['wall-clock', 'fixed-wait']],
  ['network', 'await fetch("https://example.invalid")', ['network']],
  ['template expression', 'const result = `prefix ${spawnSync(process.execPath, [])}`', ['child-process']],
  ['adjacent to mock', 'vi.mock("module", () => Date.now())\nspawnSync(process.execPath, [])', ['child-process']],
  ['unrelated environment', 'const source = process.env.SOURCE_OVERRIDE\nspawnSync(process.execPath, [])', ['child-process']],
]

for (const [name, source, families] of counted) {
  test(`real call: ${name}`, () => expectFamilies(source, families, `${name} must remain dependency evidence`))
}

for (const reader of ['readFileSync', 'readdirSync', 'existsSync', 'statSync', 'readFile']) {
  test(`repository read family: ${reader}`, () => {
    expectFamilies(`${reader}(join(__dirname, "data"))`, [], `${reader} repository input`)
    expectFamilies(`${reader}(unknownPath)`, ['filesystem-outside-temp'], `${reader} unknown input`)
  })
}

test('masking preserves every line break and evidence line number', () => {
  for (let size = 0; size < 50; size++) {
    const source = '\n'.repeat(size) + '/* ignored\r\nDate.now() */\nconst s = `text\n`;\nDate.now()\n'
    const masked = maskSource(source)
    assert.equal(masked.length, source.length)
    assert.deepEqual([...masked.matchAll(/\r?\n/g)].map(match => match.index), [...source.matchAll(/\r?\n/g)].map(match => match.index))
    assert.deepEqual(classifySource(source).evidence.map(item => item.line), [size + 5])
  }
})

test('evidence points to the real call after multiline mocks, imports and templates', () => {
  const source = 'import {\nspawnSync\n} from "node:child_process"\nvi.mock("x", () => {\nDate.now()\n})\nconst text = `\nDate.now()\n`\nspawnSync(process.execPath, [])'
  const row = expectFamilies(source, ['child-process'])
  assert.deepEqual(row.evidence, [{ line: 10, text: 'spawnSync(process.execPath, [])' }])
})

test('integration labels and explicit overrides retain the old row contract', () => {
  assert.equal(classifySource('Date.now()', 'example.integration.test.ts').verdict, 'keep-integration')
  assert.equal(classifySource('', 'example.e2e.sh').kind, 'integration')
  const override = { families: [], verdict: 'clean', why: 'Controlled boundary.', lines: [2] }
  const row = classifySource('// header\nDate.now()', 'example.test.ts', override)
  assert.deepEqual(row, { file: 'example.test.ts', kind: 'unit', families: [], verdict: 'clean', why: override.why,
    evidence: [{ line: 2, text: 'Date.now()' }] })
})

function writeFixture(root: string, file: string, source: string) {
  const target = path.join(root, file)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, source)
}

test('checkout traversal, overrides and atomic output replacement', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dependency-classifier-'))
  try {
    writeFixture(root, 'toolkit/a.test.ts', 'Date.now()')
    writeFixture(root, 'plugin/b.test.mjs', 'spawnSync(process.execPath, [])')
    writeFixture(root, 'plugins/c.integration.test.ts', 'Date.now()')
    for (const dir of ['node_modules', '.git', 'dist', 'coverage']) writeFixture(root, `toolkit/${dir}/ignored.test.ts`, 'Date.now()')
    writeFixture(root, 'toolkit/ignored.ts', 'Date.now()')
    writeFixture(root, 'output/overrides.json', JSON.stringify({ 'toolkit/a.test.ts': { families: [], verdict: 'clean' } }))
    const output = path.join(root, 'output')
    const inventory = runInventory(root, output)
    assert.deepEqual(inventory.map(row => row.file), ['plugin/b.test.mjs', 'plugins/c.integration.test.ts', 'toolkit/a.test.ts'])
    assert.equal(inventory.at(-1).verdict, 'clean')
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(output, 'inventory.json'), 'utf8')), inventory)
    assert.equal(fs.readFileSync(path.join(output, 'convert-list.txt'), 'utf8'), 'plugin/b.test.mjs\tchild-process')
    runInventory(root, output)
    assert.deepEqual(fs.readdirSync(output).sort(), ['convert-list.txt', 'inventory.json', 'overrides.json'])
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

// What each OS reports when a file is renamed onto an existing directory (Windows refuses with EPERM).
const renameOntoDirectory: Record<string, string> = { linux: 'EISDIR', darwin: 'EISDIR', win32: 'EPERM' }

test('a failed rename preserves the existing output and cleans its temporary file', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dependency-classifier-'))
  try {
    fs.mkdirSync(path.join(root, 'inventory.json'))
    assert.throws(() => runInventory(root, root), { code: renameOntoDirectory[process.platform], syscall: 'rename' })
    assert.deepEqual(fs.readdirSync(root), ['inventory.json'])
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

for (const [platform, code] of Object.entries(renameOntoDirectory)) {
  test(`a rename refused with the ${platform} code reaches the caller unchanged and leaves no temporary file`, () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dependency-classifier-'))
    const refused = Object.assign(new Error(`${code}: rename refused`), { code, syscall: 'rename' })
    const files = { ...fs, renameSync: () => { throw refused } }
    try {
      fs.writeFileSync(path.join(root, 'inventory.json'), 'previous')
      assert.throws(() => atomicWrite(path.join(root, 'inventory.json'), 'next', files), (error: unknown) => error === refused)
      assert.deepEqual(fs.readdirSync(root), ['inventory.json'])
      assert.equal(fs.readFileSync(path.join(root, 'inventory.json'), 'utf8'), 'previous')
    } finally { fs.rmSync(root, { recursive: true, force: true }) }
  })
}

for (const name of ['local-callees', 'local-receivers', 'path-flow']) {
  test(`provenance regression: ${name}`, () => {
    let source = fs.readFileSync(new URL(`${name}.test.ts.txt`, fixtureRoot), 'utf8')
    if (name === 'local-callees') source = source.replace('const launch = () => nativeSpawn(process.execPath, [])', '')
    expectFamilies(source, [], `${name} must follow bindings and path inputs`)
  })
}

test('local wrappers retain native dependency evidence in their bodies', () => {
  const source = fs.readFileSync(new URL('local-callees.test.ts.txt', fixtureRoot), 'utf8')
  expectFamilies(source, ['child-process'])
})

const bindingBoundaries: [string, string, string[]][] = [
  ['shadowed import', 'import { spawnSync } from "node:child_process"\nfunction f(spawnSync: Function) { spawnSync() }\nspawnSync(process.execPath, [])', ['child-process']],
  ['native function alias', 'import { spawnSync } from "node:child_process"\nconst launch = spawnSync\nlaunch(process.execPath, [])', ['child-process']],
  ['native namespace alias', 'import child from "node:child_process"\nconst runner = child\nrunner.spawn(process.execPath, [])', ['child-process']],
  ['native filesystem alias', 'import fs from "node:fs"\nconst io = fs\nio.writeFileSync("/outside", "x")', ['filesystem-outside-temp']],
  ['native destructuring', 'import fs from "node:fs"\nconst { writeFileSync: save } = fs\nsave("/outside", "x")', ['filesystem-outside-temp']],
  ['local function body', 'function spawnSync() { Date.now() }\nspawnSync()', ['wall-clock']],
  ['local regex receiver', 'const match = /value/.exec(text)', []],
  ['mixed scanner inputs', 'function scan(dir) { readdirSync(dir) }\nscan(import.meta.dirname)\nscan(process.env.INPUT)', ['filesystem-outside-temp']],
  ['repository mutation', 'function mutate(dir) { writeFileSync(join(dir, "file"), "x") }\nmutate(import.meta.dirname)', ['filesystem-outside-temp']],
  ['recursive returns', 'function scan(dir) { readdirSync(dir); return scan(dir) }\nscan(import.meta.dirname)', []],
  ['unbound scanner', 'function scan(dir) { readFileSync(dir) }', ['filesystem-outside-temp']],
]

for (const [name, source, families] of bindingBoundaries) {
  test(`binding boundary: ${name}`, () => expectFamilies(source, families, name))
}

test('an unknown scanner caller cannot be hidden by repository or temporary callers', () => {
  const source = fs.readFileSync(new URL('path-flow.test.ts.txt', fixtureRoot), 'utf8')
  expectFamilies(`${source}\nscan(process.env.INPUT)`, ['filesystem-outside-temp'])
})
