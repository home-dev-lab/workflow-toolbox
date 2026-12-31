import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { afterEach, expect, it } from 'vitest'
import { privateAdoptCli, privateAdoptEnv, privateModuleCli, privateOperatorCli } from './private-adopt-cli.js'
import { withoutRealDeps } from './no-real-deps.js'

const cleanup: Array<() => void> = []
afterEach(() => { for (const remove of cleanup.splice(0)) remove() })
function entry(source: string) {
  const root = mkdtempSync(join(tmpdir(), 'private-adopt-cli-'))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'install.mjs'); writeFileSync(file, source)
  return { root, cwd: realpathSync(root), file, env: privateAdoptEnv(root) }
}

it('runs the complete async entry with exact argv, cwd, environment, clock and output', () => {
  const f = entry(`await Promise.resolve(); process.stdout.write(JSON.stringify({ argv: process.argv.slice(2),
    cwd: process.cwd(), home: process.env.HOME, at: Date.now() })); process.stderr.write('error'); process.exitCode = 9`)
  expect(privateAdoptCli(process.execPath, [f.file, '', 'λ', '--flag'], { env: f.env })).toEqual({
    status: 9, signal: null, stderr: 'error', stdout: JSON.stringify({ argv: ['', 'λ', '--flag'],
      cwd: f.cwd, home: join(f.root, 'home'), at: 1800000000000 }),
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
  expect(privateAdoptCli(process.execPath, [f.file], { cwd, input: 'payload' }).stdout).toBe(realpathSync(cwd) + ':payload')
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

it('operator entries keep async completion, descriptor output and immediate exits through promise catches', () => {
  const f = entry(`import fs from 'node:fs';
    await Promise.resolve(); fs.writeSync(1, 'λ'); fs.writeSync(2, 'detail');
    async function main() { process.exit(137) }
    main().catch(error => process.stdout.write('caught: ' + error.message))`)
  expect(withoutRealDeps(() => privateOperatorCli(f.file, ['--flag'], f.root))).toEqual({
    status: 137, signal: null, stdout: 'λ', stderr: 'detail',
  })
})

it('operator command overrides receive exact argv and options while the omitted adapter refuses launch', () => {
  const f = entry(`import { spawnSync } from 'node:child_process';
    const result = spawnSync('fixture-tool', ['--value', 'λ'], { encoding: 'utf8' });
    process.stdout.write(JSON.stringify({ status: result.status, code: result.error?.code }))`)
  expect(privateOperatorCli(f.file, [], f.root).stdout).toBe('{"status":null,"code":"ENOENT"}')
  const calls: unknown[][] = []
  const result = privateOperatorCli(f.file, [], f.root, {}, { 'node:child_process': {
    spawnSync: (...args: unknown[]) => { calls.push(args); return { status: 7 } },
  } })
  expect(result.stdout).toBe('{"status":7}')
  expect(calls).toEqual([['fixture-tool', ['--value', 'λ'], { encoding: 'utf8' }]])
})

it('module interpreter keeps omitted environment and stdin distinct from explicit input', () => {
  const f = entry(`import fs from 'node:fs'; process.stdout.write(JSON.stringify({
    keys: Object.keys(process.env), input: fs.readFileSync(0, 'utf8'), cwd: process.cwd() }))`)
  expect(privateModuleCli(process.execPath, [f.file], { cwd: f.root })).toEqual({ status: 0, signal: null,
    stdout: JSON.stringify({ keys: [], input: '', cwd: f.cwd }), stderr: '' })
  expect(privateModuleCli(process.execPath, [f.file], { cwd: f.root, input: 'λ', env: { HOME: '' } }).stdout)
    .toBe(JSON.stringify({ keys: ['HOME'], input: 'λ', cwd: f.cwd }))
})

it.each([undefined, '', 'chosen-home'])('operator HOME fallback stays private for %j', home => {
  const f = entry(`import os from 'node:os'; process.stdout.write(os.homedir())`)
  const env = home === undefined ? {} : { HOME: home && join(f.root, home) }
  expect(privateOperatorCli(f.file, [], f.root, env).stdout).toBe(join(f.root, home || 'home'))
})

it('operator stream callbacks complete protocol refusals and preserve their exit status', () => {
  const f = entry(`process.stdin.on('end', () => {});
    setTimeout(() => process.stdout.write('', () => process.exit(2)), 30000)`)
  expect(privateOperatorCli(f.file, [], f.root)).toEqual({ status: 2, signal: null, stdout: '', stderr: '' })
})

const naturalImport = `import { naturalExit } from ${JSON.stringify(new URL('../../../../../plugin/bin/lib/natural-exit.mjs', import.meta.url).href)};`

it.each([0, 1])('operator natural exit releases its stdin and reports %i', code => {
  const f = entry(`${naturalImport} naturalExit(${code}, process.stdin)`)
  expect(privateOperatorCli(f.file, [], f.root)).toEqual({ status: code, signal: null, stdout: '', stderr: '' })
})

it('operator natural exit codes stay inside their own run', () => {
  const before = process.exitCode
  const f = entry(`${naturalImport} naturalExit(1, process.stdin)`)
  expect(privateOperatorCli(f.file, [], f.root).status).toBe(1)
  writeFileSync(f.file, `process.stdout.write('next')`)
  expect(privateOperatorCli(f.file, [], f.root)).toEqual({ status: 0, signal: null, stdout: 'next', stderr: '' })
  writeFileSync(f.file, `${naturalImport} naturalExit(1); process.exit(3); process.stdout.write('after')`)
  expect(privateOperatorCli(f.file, [], f.root)).toEqual({ status: 3, signal: null, stdout: '', stderr: '' })
  expect(process.exitCode).toBe(before)
})
