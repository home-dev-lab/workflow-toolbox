import assert from 'node:assert/strict'
import { test } from 'vitest'
import { classifySource } from '../test-conversion/classify-dependencies.mjs'

const FS = 'filesystem-outside-temp'
const helper = `function withTempDir(fn) { const dir = mkdtempSync(join(tmpdir(), 'case-')); return fn(dir) }
  function withDir(fn, base) { return fn(base) }
  `

const cases: [string, string, string[]][] = [
  ['let assigned in a hook, then removed', `let dir
    beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'case-')) })
    afterEach(() => { rmSync(dir, { recursive: true }) })`, []],
  ['let with placeholder then temp', `let dir = ''
    beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'case-')) })
    test('fixture', () => { writeFileSync(join(dir, 'a'), 'x') })`, []],
  ['let reassigned to a second temp dir', `let dir = mkdtempSync('a-')
    dir = mkdtempSync('b-')
    writeFileSync(join(dir, 'a'), 'x')`, []],
  ['let reassigned to an unknown path', `let dir = mkdtempSync('a-')
    dir = elsewhere()
    writeFileSync(join(dir, 'a'), 'x')`, [FS]],
  ['let assigned to an unknown path in a hook', `let dir
    beforeEach(() => { dir = elsewhere() })
    writeFileSync(join(dir, 'a'), 'x')`, [FS]],
  ['let assigned to cwd', `let dir = mkdtempSync('a-')
    dir = process.cwd()
    writeFileSync(join(dir, 'a'), 'x')`, [FS]],
  ['callback parameter holds a temp dir', `${helper}withTempDir(dir => writeFileSync(join(dir, 'x'), 'y'))`, []],
  ['callback parameter with a block body', `${helper}withTempDir((dir) => {
    mkdirSync(join(dir, 'a')); writeFileSync(join(dir, 'a', 'x'), 'y') })`, []],
  ['callback parameter holds an unknown path', `${helper}withDir(dir => writeFileSync(join(dir, 'x'), 'y'), elsewhere())`, [FS]],
  ['callback parameter holds cwd', `${helper}withDir(dir => writeFileSync(join(dir, 'x'), 'y'), process.cwd())`, [FS]],
  ['callback with an unknown caller', `function run(fn, base) { return fn(base) }
    run(dir => writeFileSync(join(dir, 'x'), 'y'), process.env.DATA_DIR)`, [FS]],
  ['object property holds a temp dir', `const ctx = {}
    ctx.dir = mkdtempSync(join(tmpdir(), 'case-'))
    writeFileSync(join(ctx.dir, 'x'), 'y')`, []],
  ['object property assigned in a hook', `const ctx = { dir: '' }
    beforeEach(() => { ctx.dir = mkdtempSync('case-') })
    afterEach(() => rmSync(ctx.dir, { recursive: true }))`, []],
  ['object property overwritten with an unknown path', `const ctx = {}
    ctx.dir = mkdtempSync('case-')
    ctx.dir = elsewhere()
    writeFileSync(join(ctx.dir, 'x'), 'y')`, [FS]],
  ['object property holds an outside path', `const ctx = {}
    ctx.dir = '/outside/data'
    writeFileSync(join(ctx.dir, 'x'), 'y')`, [FS]],
  ['sibling property stays separate', `const ctx = {}
    ctx.dir = mkdtempSync('case-')
    ctx.other = elsewhere()
    writeFileSync(join(ctx.other, 'x'), 'y')`, [FS]],
  ['let reassigned to the real home directory', `let dir = mkdtempSync('a-')
    dir = os.homedir()
    writeFileSync(join(dir, 'a'), 'x')`, [FS, 'real-home-env']],
  ['forEach callback over pushed temp dirs', `const dirs = []
    dirs.push(mkdtempSync('case-'))
    after(() => dirs.forEach(dir => rmSync(dir, { recursive: true })))`, []],
  ['forEach callback over a pushed outside path', `const dirs = []
    dirs.push(mkdtempSync('case-')); dirs.push(elsewhere())
    after(() => dirs.forEach(dir => rmSync(dir, { recursive: true })))`, [FS]],
  ['write under cwd', `writeFileSync(join(process.cwd(), 'x'), 'y')`, [FS]],
  ['conditional temp reassignment', `let dir = null
    dir = flag ? mkdtempSync('a-') : mkdtempSync('b-')
    writeFileSync(join(dir, 'x'), 'y')`, []],
  ['conditional outside reassignment', `let dir = undefined
    dir = flag ? mkdtempSync('a-') : '/outside'
    writeFileSync(join(dir, 'x'), 'y')`, [FS]],
  ['named callback parameter', `${helper}function write(dir) { writeFileSync(join(dir, 'x'), 'y') }
    withTempDir(write)`, []],
  ['callback with mixed callers', `${helper}const write = dir => writeFileSync(join(dir, 'x'), 'y')
    withTempDir(write); withDir(write, '/outside')`, [FS]],
  ['nested object property', `const ctx = { paths: {} }
    ctx.paths.dir = mkdtempSync('case-')
    writeFileSync(join(ctx.paths.dir, 'x'), 'y')`, []],
  ['temp sibling stays separate from outside property', `const ctx = {}
    ctx.dir = mkdtempSync('case-')
    ctx.other = elsewhere()
    writeFileSync(join(ctx.dir, 'x'), 'y')`, []],
]

for (const [name, source, expected] of cases) {
  test(`temp flow: ${name}`, () => {
    const row = classifySource(source)
    assert.deepEqual(row.families, expected, `${name}: exact dependency families`)
    assert.equal(row.verdict, expected.length ? 'convert' : 'clean', `${name}: unit verdict`)
    assert.equal(classifySource(source, 'fixture.integration.test.ts').verdict, 'keep-integration')
  })
}
