import { copyFileSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { quotaCli } from './private-quota-cli.js'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function fixture(source: string) {
  const root = mkdtempSync(join(tmpdir(), 'quota-cli-contract-'))
  roots.push(root)
  const entry = join(root, 'entry.mjs')
  writeFileSync(entry, source)
  return { root, entry }
}

it('executes the unmodified entry with private defaults and preserves signal-style exits', () => {
  const { root, entry } = fixture(`import { homedir } from 'node:os';
    console.log(JSON.stringify({ home: homedir(), cwd: process.cwd(), now: Date.now(), env: process.env, args: process.argv.slice(2), pid: process.pid }));
    try { process.exit(143) } catch (error) { console.log('must not catch exit') }`)
  expect(quotaCli(entry, { home: root })).toEqual({ status: 143, stderr: '',
    stdout: `${JSON.stringify({ home: root, cwd: root, now: 1_800_000_000_000, env: {}, args: [], pid: 41 })}\n` })
})

it('passes distinct roots, argv, environment and advancing time to the entry', () => {
  const { root, entry } = fixture(`console.log(JSON.stringify([process.cwd(), process.argv.slice(2), process.env.VALUE, Date.now(), new Date().toISOString()]));`)
  let now = 1000
  expect(quotaCli(entry, { home: root, cwd: '/fixture/project', args: ['--value', 'é'], env: { VALUE: '' }, now: () => now++ }).stdout)
    .toBe('["/fixture/project",["--value","é"],"",1000,"1970-01-01T00:00:01.001Z"]\n')
})

it('keeps real filesystem failures and exact writes through the explicit adapter', () => {
  const { root, entry } = fixture(`import { writeFileSync } from 'node:fs';
    try { writeFileSync(process.env.MISSING, 'é') } catch (error) { console.log(error.code) }
    writeFileSync(process.env.OUTPUT, 'distinct é', 'utf8');`)
  const output = join(root, 'output')
  expect(quotaCli(entry, { home: root, env: { MISSING: join(root, 'missing', 'file'), OUTPUT: output } }).stdout).toBe('ENOENT\n')
  expect(readFileSync(output, 'utf8')).toBe('distinct é')
})

it('does not allow an unprovided builtin or a real network fallback', () => {
  const { root, entry } = fixture(`await fetch('https://example.invalid')`)
  expect(() => quotaCli(entry, { home: root })).toThrow('unexpected network')
  writeFileSync(entry, `import net from 'node:net'; net.connect(80)`)
  expect(() => quotaCli(entry, { home: root })).toThrow('unprovided import: node:net')
})

function naturalFixture(body: string) {
  const { root, entry } = fixture(`import { naturalExit } from './natural-exit.mjs';\n${body}`)
  copyFileSync(new URL('../../../../../plugin/bin/lib/natural-exit.mjs', import.meta.url), join(root, 'natural-exit.mjs'))
  return { root, run: () => quotaCli(entry, { home: root }) }
}

it('reports the code of a natural exit and never carries it into another run or the runner', () => {
  const before = process.exitCode
  expect(naturalFixture(`naturalExit(1)`).run().status).toBe(1)
  expect(naturalFixture(`process.stdout.write(String(process.exitCode))`).run()).toEqual({ status: 0, stdout: '0', stderr: '' })
  expect(process.exitCode).toBe(before)
})

it('reports an immediate exit over an earlier natural code and runs nothing after it', () => {
  const f = naturalFixture(`naturalExit(1); process.exit(3); process.stdout.write('after')`)
  expect(f.run()).toEqual({ status: 3, stdout: '', stderr: '' })
})
