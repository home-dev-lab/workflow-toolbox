import { afterEach, expect, it } from 'vitest'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import * as memory from '../../../../test-support/memory-hook-files.js'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FixtureDate, privatePluginCli } from './private-plugin-cli.js'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function fixture(source: string) {
  const cwd = mkdtempSync(join(tmpdir(), 'private-cli-contract-'))
  roots.push(cwd)
  const file = join(cwd, 'entry.mjs')
  writeFileSync(file, source)
  return { cwd, file }
}

it('executes the entry with private defaults and exact argv, stdin, clock and output', () => {
  const f = fixture(`import fs from 'node:fs'; import os from 'node:os';
    process.stdout.write(JSON.stringify({cwd:process.cwd(),home:os.homedir(),env:process.env.HOME,
      args:process.argv.slice(2),input:fs.readFileSync(0,'utf8'),at:Date.now()}));
    process.stderr.write('detail'); process.exitCode=7`)
  expect(privatePluginCli(f.file, { cwd: f.cwd })).toMatchObject({ status: 7, stderr: 'detail',
    stdout: JSON.stringify({ cwd: f.cwd, home: join(f.cwd, 'home'), env: join(f.cwd, 'home'), args: [], input: '', at: 1785672000000 }) })
  expect(privatePluginCli(f.file, { cwd: f.cwd, args: ['--value', 'é'], input: 'distinct', env: { HOME: '' } }).stdout)
    .toBe(JSON.stringify({ cwd: f.cwd, home: join(f.cwd, 'home'), env: '', args: ['--value', 'é'], input: 'distinct', at: 1785672000000 }))
})

it('uses real filesystem failure semantics and refuses unknown imports', () => {
  const f = fixture(`import fs from 'node:fs'; fs.writeFileSync(process.env.HOME+'/absent/value','x')`)
  expect(() => privatePluginCli(f.file, { cwd: f.cwd })).toThrow('ENOENT')
  writeFileSync(f.file, `import net from 'node:net'; net.connect()`)
  expect(() => privatePluginCli(f.file, { cwd: f.cwd })).toThrow('unprovided import: node:net')
})

it('preserves explicit instants and uses UTC calendar fields independently of host timezone', () => {
  const value = new FixtureDate('2026-08-02T00:00:00Z')
  expect([value.getFullYear(), value.getMonth(), value.getDate()]).toEqual([2026, 7, 2])
  expect(new FixtureDate().toISOString()).toBe('2026-08-02T12:00:00.000Z')
})

it('serves injected filesystem reads and writes throughout the module graph without disk writes', () => {
  const f = fixture(`import './child.mjs'`)
  writeFileSync(join(f.cwd, 'child.mjs'), `import fs from 'node:fs'; import { readFileSync } from 'node:fs';
    fs.writeFileSync(process.cwd()+'/result', readFileSync(process.cwd()+'/input','utf8'));
    fs.writeSync(1,fs.readFileSync(process.cwd()+'/result','utf8'))`)
  memory.prepareFiles()
  memory.mkdirSync(f.cwd, { recursive: true })
  memory.writeFileSync(join(f.cwd, 'input'), 'injected-only é')
  const result = privatePluginCli(f.file, { cwd: f.cwd, files: memory.memoryFiles as unknown as typeof import('node:fs') })
  expect(result).toMatchObject({ status: 0, stdout: 'injected-only é', stderr: '' })
  expect(memory.readFileSync(join(f.cwd, 'result'), 'utf8')).toBe('injected-only é')
  expect(existsSync(join(f.cwd, 'input'))).toBe(false)
  expect(existsSync(join(f.cwd, 'result'))).toBe(false)
})
