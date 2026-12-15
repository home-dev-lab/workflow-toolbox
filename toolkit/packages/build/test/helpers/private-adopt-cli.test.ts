import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { afterEach, expect, it } from 'vitest'
import { privateAdoptCli, privateAdoptEnv } from './private-adopt-cli.js'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function entry(source: string) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'private-adopt-cli-'))); roots.push(root)
  const file = join(root, 'install.mjs'); writeFileSync(file, source)
  return { root, file, env: privateAdoptEnv(root) }
}

it('runs the complete async entry with exact argv, cwd, environment, clock and output', () => {
  const f = entry(`await Promise.resolve(); process.stdout.write(JSON.stringify({ argv: process.argv.slice(2),
    cwd: process.cwd(), home: process.env.HOME, at: Date.now() })); process.stderr.write('error'); process.exitCode = 9`)
  expect(privateAdoptCli(process.execPath, [f.file, '', 'λ', '--flag'], { env: f.env })).toEqual({
    status: 9, signal: null, stderr: 'error', stdout: JSON.stringify({ argv: ['', 'λ', '--flag'],
      cwd: f.root, home: join(f.root, 'home'), at: 1800000000000 }),
  })
})

it('preserves immediate exit through script catches and never runs the following write', () => {
  const f = entry(`try { process.stdout.write('before'); process.exit(129) } catch(error) { process.stdout.write('caught') }`)
  expect(privateAdoptCli(process.execPath, [f.file], { env: f.env })).toEqual({ status: 129, signal: null, stdout: 'before', stderr: '' })
})

it('passes real fs explicitly, keeps relative modules, and rejects a missing write parent', () => {
  const f = entry(`import fs from 'node:fs'; import { value } from './value.mjs';
    fs.writeFileSync(process.env.RESULT, value); try { fs.writeFileSync(process.env.MISSING, 'x') }
    catch (error) { process.stdout.write(error.code) }`)
  writeFileSync(join(f.root, 'value.mjs'), "export const value = 'distinct λ'")
  const target = join(f.root, 'result')
  const result = privateAdoptCli(process.execPath, [f.file], { env: { ...f.env, RESULT: target, MISSING: join(f.root, 'missing', 'file') } })
  expect(result).toEqual({ status: 0, signal: null, stdout: 'ENOENT', stderr: '' })
  expect(readFileSync(target, 'utf8')).toBe('distinct λ')
})

it('uses the supplied cwd and stdin without consulting the parent process', () => {
  const f = entry(`import fs from 'node:fs'; process.stdout.write(process.cwd() + ':' + fs.readFileSync(0, 'utf8'))`)
  const cwd = join(f.root, 'cwd'); mkdirSync(cwd)
  expect(privateAdoptCli(process.execPath, [f.file], { cwd, input: 'payload' }).stdout).toBe(cwd + ':payload')
})

it('refuses an unexpected executable, entry, asynchronous child and unsettled entry', () => {
  const f = entry(`import { spawn } from 'node:child_process'; spawn('unexpected')`)
  expect(() => privateAdoptCli('wrong', [f.file])).toThrow('unexpected executable: wrong')
  expect(() => privateAdoptCli(process.execPath, ['wrong.mjs'])).toThrow('unexpected entry: wrong.mjs')
  expect(() => privateAdoptCli(process.execPath, [f.file], { env: f.env })).toThrow('unexpected asynchronous child')
  writeFileSync(f.file, 'await new Promise(() => {})')
  expect(() => privateAdoptCli(process.execPath, [f.file], { env: f.env })).toThrow('installer left pending external work')
})

it('keeps serialized launcher function bytes identical to the real ESM module', async () => {
  const f = entry(`import fs from 'node:fs'; import { renderScriptShim } from ${JSON.stringify(new URL('../../../../../plugin/bin/lib/host/adopted-script-shim.mjs', import.meta.url).href)};
    fs.writeFileSync(process.env.RESULT, renderScriptShim('wt-lane.mjs'))`)
  const target = join(f.root, 'shim')
  const result = privateAdoptCli(process.execPath, [f.file], { env: { ...f.env, RESULT: target } })
  const original = createRequire(import.meta.url)('../../../../../plugin/bin/lib/host/adopted-script-shim.mjs')
  const expected = original.renderScriptShim('wt-lane.mjs')
  expect(result.status).toBe(0)
  expect(readFileSync(target, 'utf8')).toBe(expected)
})
