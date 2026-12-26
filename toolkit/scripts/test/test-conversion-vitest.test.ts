import assert from 'node:assert/strict'
import { test } from 'vitest'
import { classifySource } from '../test-conversion/classify-dependencies.mjs'
import { inventoryTotals, printInventory } from '../test-conversion/run.mjs'
import { inventoryFor } from '../test-conversion/classify-dependencies.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const cases: [string, string, string[]][] = [
  ['cleanup keeps fake clock', `beforeEach(() => vi.useFakeTimers()); afterEach(() => vi.useRealTimers()); it('fake', () => {Date.now(); setTimeout(done, 5)})`, []],
  ['restore exposes native call', `vi.useFakeTimers(); Date.now(); vi.useRealTimers(); Date.now()`, ['wall-clock']],
  ['restore inside test', `it('mixed', () => {vi.useFakeTimers(); Date.now(); vi.useRealTimers(); setTimeout(done, 5)})`, ['fixed-wait', 'wall-clock']],
  ['sibling tests isolated', `it('fake',()=>{vi.useFakeTimers(); Date.now()}); it('real',()=>Date.now())`, ['wall-clock']],
  ['nested suites isolated', `describe('fake',()=>{beforeEach(()=>vi.useFakeTimers()); it('clock',()=>Date.now())}); describe('real',()=>{it('clock',()=>Date.now())})`, ['wall-clock']],
  ['concurrent table', `describe.concurrent('clock',()=>{beforeEach(()=>vi.useFakeTimers()); afterEach(()=>vi.useRealTimers()); it.each([1,2])('case',()=>{vi.setSystemTime(42); Date.now()})})`, []],
  ['set time alone is not fake', `vi.setSystemTime(42); setTimeout(done, 5)`, ['fixed-wait', 'wall-clock']],
  ['mock binding', `import fs from 'node:fs'; vi.mock('node:fs',()=>({readFileSync:()=>''})); fs.readFileSync('/outside')`, []],
  ['spy with replacement', `vi.spyOn(Date, 'now').mockReturnValue(42); Date.now()`, []],
  ['spy without replacement remains native', `vi.spyOn(Date, 'now'); Date.now()`, ['wall-clock']],
  ['date spy does not seal performance', `vi.spyOn(Date, 'now').mockReturnValue(42); performance.now()`, ['wall-clock']],
  ['timer subset does not seal timers', `vi.useFakeTimers({toFake:['Date']}); Date.now(); setTimeout(done,5)`, ['fixed-wait', 'wall-clock']],
  ['timer subset does not seal date', `vi.useFakeTimers({toFake:['setTimeout']}); setTimeout(done,5); Date.now()`, ['wall-clock']],
  ['setup does not seal module scope', `beforeEach(()=>vi.useFakeTimers()); const started=Date.now(); it('clock',()=>Date.now())`, ['wall-clock']],
  ['environment stub', `beforeEach(()=>vi.stubEnv('HOME','/fixture')); afterEach(()=>vi.unstubAllEnvs()); it('env',()=>process.env.HOME)`, []],
  ['environment restore', `vi.stubEnv('HOME','/fixture'); vi.unstubAllEnvs(); process.env.HOME`, ['real-home-env']],
  ['type only imports do not shadow runtime', `import type {Date} from './types.js'; Date.now()`, ['wall-clock']],
  ['inline type import', `import {type Date, version} from './types.js'; Date.now()`, ['wall-clock']],
  ['casts preserve native alias', `import fs from 'node:fs'; const io = fs as unknown as typeof fs; io.readFileSync('/outside')`, ['filesystem-outside-temp']],
  ['satisfies preserves native alias', `import fs from 'node:fs'; const io = fs satisfies Record<string,unknown>; io.readFileSync('/outside')`, ['filesystem-outside-temp']],
  ['generics preserve native calls', `import {execFileSync} from 'node:child_process'; execFileSync<Buffer>('git',['status'])`, ['child-process', 'external-binary', 'git-repo']],
  ['generic helper temp return', `function fixture<T>(): string {return join(tmpdir(),'data')}; const file=fixture<string>(); readFileSync(file)`, []],
  ['enum initializer native', `export enum Epoch { Now = Date.now() }`, ['wall-clock']],
  ['exported typed body', `export function clock<T>(): number {return Date.now()}`, ['wall-clock']],
  ['ambient override beside repo read', `const file = process.env.INPUT || join(__dirname,'source.ts'); readFileSync(file); readFileSync(join(__dirname,'source.ts'))`, ['filesystem-outside-temp']],
  ['committed source URL', `const file=new URL('../source.ts',import.meta.url); readFileSync(file)`, []],
  ['environment selects committed inputs', `const file=process.env.MODE ? join(__dirname,'one.ts') : join(__dirname,'two.ts'); readFileSync(file)`, []],
  ['disk backed fixture not exempt', `import {fixtureFilesystem as fs} from './helpers/fixture-filesystem.js'; fs.readFileSync('/outside')`, ['filesystem-outside-temp']],
  ['owned clock', `import {fixedDate} from './helpers/unit-host-clock.mjs'; const Date=fixedDate(()=>42); Date.now()`, []],
  ['owned TS memory alias', `import {memoryFiles} from './helpers/memory-files.js'; const host=memoryFiles(), fs=host.fs as Files; fs.writeFileSync('/fixture','x')`, []],
  ['wall clock toolbox shape', `const deadline=Date.now()+15000; while(Date.now()<deadline) await new Promise(resolve=>setTimeout(resolve,20))`, ['fixed-wait', 'wall-clock']],
  ['child toolbox shape', `import {execFileSync} from 'node:child_process'; execFileSync('git',['status'],{cwd:root})`, ['child-process', 'external-binary', 'git-repo']],
  ['network toolbox shape', `import net from 'node:net'; const server=net.createServer(socket=>socket.once('data',()=>{})); server.listen(0)`, ['network']],
]

for (const [name, source, expected] of cases) {
  test(name, () => assert.deepEqual(classifySource(source).families, expected, name))
}

test('totals count families per file and preserve zero verdicts', () => {
  const rows = [classifySource('Date.now()'), classifySource('Date.now(); Date.now()'), classifySource('')]
  assert.deepEqual(inventoryTotals(rows), {files: 3, verdicts: {convert: 2, clean: 1, 'keep-integration': 0}, families: {'wall-clock': 2}})
})

// macOS hands out temp dirs under /var, a symlink to /private/var: the checkout root the inventory
// receives and the canonical path the OS reports for its files differ. Both layouts must classify alike.
const layouts = [['direct', false], ['behind a symlink', true]] as const

function inventoryRoot(base: string, throughLink: boolean) {
  if (!throughLink) return base
  fs.mkdirSync(path.join(base, 'real'))
  fs.symlinkSync(path.join(base, 'real'), path.join(base, 'link'), 'junction')
  return path.join(base, 'link')
}

test.each(layouts)('source-selected committed default and arbitrary overrides stay distinct (%s)', (_layout, throughLink) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'conversion-source-'))
  const root = inventoryRoot(base, throughLink)
  try {
    fs.mkdirSync(path.join(root, 'toolkit/test'), { recursive: true })
    fs.writeFileSync(path.join(root, 'toolkit/test/helper.ts'), `export function source<T>(root: string): {file: string} {return {file: join(root,'input')}}`)
    fs.writeFileSync(path.join(root, 'toolkit/test/paths.test.ts'), `import {source} from './helper.js'; const {file}=source<string>(tmpdir()); readFileSync(file)`)
    fs.writeFileSync(path.join(root, 'toolkit/test/native.test.ts'), `const file=process.env.INPUT ?? join(__dirname,'input'); readFileSync(file)`)
    fs.mkdirSync(path.join(root, 'plugins'))
    fs.writeFileSync(path.join(root, 'plugins/sample.test.js'), 'Date.now()')
    const rows = inventoryFor(root)
    assert.deepEqual(rows.map(row => [row.file, row.families]), [
      ['plugins/sample.test.js', ['wall-clock']],
      ['toolkit/test/native.test.ts', ['filesystem-outside-temp']], ['toolkit/test/paths.test.ts', []],
    ])
    const output: string[] = []
    assert.deepEqual(printInventory(root, text => output.push(text)), inventoryTotals(rows))
    assert.equal(output.filter(line => /^(convert|clean)\t/.test(line)).length, 3)
    assert.ok(output.at(-1)?.startsWith('TOTALS '))
  } finally { fs.rmSync(base, { recursive: true, force: true }) }
})
