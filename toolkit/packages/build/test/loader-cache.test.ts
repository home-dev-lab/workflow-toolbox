import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it } from 'vitest'
import { inProcessCli } from './helpers/in-process-cli.mjs'

it('rereads rewritten source even when its path and length are unchanged', () => {
  const root = mkdtempSync(join(tmpdir(), 'loader-source-'))
  const file = join(root, 'entry.mjs')
  try {
    for (const value of ['first', 'other', 'first']) {
      writeFileSync(file, `process.stdout.write('${value}')`)
      expect(inProcessCli(pathToFileURL(file), { modules: {} }).stdout).toBe(value)
    }
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('reevaluates cached text with fresh exports, globals, environment and dependencies', () => {
  const url = pathToFileURL(join(tmpdir(), 'loader-context.mjs'))
  const source = `import {value} from 'fixture'; globalThis.count = (globalThis.count || 0) + 1;
    export const state = { count: globalThis.count, value, env: process.env.VALUE, now: Date.now() };
    process.stdout.write(process.cwd()); process.stderr.write(process.argv[2]); process.exitCode = value;`
  const run = (value: number) => inProcessCli(url, { source, modules: { fixture: { value } },
    env: { VALUE: String(value) }, args: [String(value)], cwd: `/fixture/${value}`,
    globals: { Date: { now: () => value } } })
  const first = run(1)
  ;(first.exports as unknown as { state: { count: number } }).state.count = 99
  const second = run(2)
  expect(second.exports).toEqual({ state: { count: 1, value: 2, env: '2', now: 2 } })
  expect(second).toMatchObject({ status: 2, stdout: '/fixture/2', stderr: '2' })
})

it('does not reuse metadata when the same source is evaluated at another URL', () => {
  const source = 'export const location = import.meta.url; export const directory = import.meta.dirname'
  for (const name of ['one', 'two', 'one']) {
    const file = join(tmpdir(), name, 'entry.mjs')
    expect(inProcessCli(pathToFileURL(file), { source, modules: {} }).exports).toEqual({
      location: pathToFileURL(file).href, directory: join(tmpdir(), name),
    })
  }
})

it('refreshes an explicit source override independently of the source on disk', () => {
  const url = new URL('./helpers/in-process-cli.mjs', import.meta.url)
  const original = readFileSync(url, 'utf8')
  for (const value of [3, 7, 3]) {
    expect(inProcessCli(url, { source: `export const value = ${value}`, modules: {} }).exports).toEqual({ value })
  }
  expect(readFileSync(url, 'utf8')).toBe(original)
})

it('preserves repeated error identity and terminal exits on cached text', () => {
  const url = pathToFileURL(join(tmpdir(), 'loader-error.mjs'))
  const source = 'try { if (process.env.FAIL) throw require("error"); process.exit(9) } catch (error) { throw error }'
  for (let index = 0; index < 2; index++) {
    const error = new Error(`error ${index}`)
    expect(() => inProcessCli(url, { source, modules: { error }, env: { FAIL: '1' } })).toThrow(error)
    expect(inProcessCli(url, { source, modules: {} }).status).toBe(9)
  }
})
