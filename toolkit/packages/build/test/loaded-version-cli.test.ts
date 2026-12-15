import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it } from 'vitest'
import { moduleSandbox } from './helpers/module-sandbox.js'
// @ts-expect-error runtime module
import { loadedVersionModule } from '../../../test-support/loaded-version-fixture.mjs'

const cli = fileURLToPath(loadedVersionModule('bin/wt-loaded-version.mjs'))
const verdicts: unknown[] = []
afterEach(() => { verdicts.length = 0 })
function run(...args: string[]) {
  let stdout = '', stderr = ''
  const exit = (code: number) => { process.exitCode = code; throw exit }
  const process = { argv: ['node', cli, ...args], exitCode: 0, exit, platform: 'linux', pid: 41, getuid: () => 1000, env: {},
    stdout: { write: (text: string) => { stdout += text } }, stderr: { write: (text: string) => { stderr += text } } }
  const hostProcfs = { readSelfLink: () => { verdicts.push('self'); return '41' },
    listProcesses: () => { verdicts.push('census'); return [] } }
  try {
    moduleSandbox({ 'node:fs': fs, '../procfs.mjs': { hostProcfs } }, { process, __exit: exit },
      (file) => fs.readFileSync(file, 'utf8').replaceAll('catch (error) {', 'catch (error) { if (error === __exit) throw error;')).load(cli)
  } catch (error) { if (error !== exit) throw error }
  return { status: process.exitCode, stdout, stderr }
}

it('--help prints usage and exits 0', () => {
  const result = run('--help')
  expect(result.status).toBe(0)
  expect(result.stdout).toMatch(/^Usage: wt-loaded-version --plugin <name>/)
})

it('a missing --plugin is exit 2 with the reason', () => {
  const result = run('--expect', '1.0.0')
  expect(result.status).toBe(2)
  expect(result.stderr).toContain('--plugin <name> is required')
})

it('a plugin name that is not a path segment is exit 2', () => {
  const result = run('--plugin', '../etc', '--list')
  expect(result.status).toBe(2)
  expect(result.stderr).toMatch(/plugin name must match/)
})

it('neither --expect nor --list is exit 2, never a silent listing', () => {
  const result = run('--plugin', 'demo')
  expect(result.status).toBe(2)
  expect(result.stderr).toContain('exactly one of --expect <version> or --list')
})

it('an unknown argument is exit 2', () => {
  const result = run('--plugin', 'demo', '--bogus')
  expect(result.status).toBe(2)
  expect(result.stderr).toContain('unexpected argument "--bogus"')
})

it('a scan prints the summary line first and exits with its own code', () => {
  const result = run('--plugin', 'no-such-plugin-for-this-test', '--expect', '1.0.0')
  const summary = result.stdout.split('\n')[0] ?? ''
  expect(summary).toBe('loaded-version: plugin=no-such-plugin-for-this-test expect=1.0.0 sessions=0 current=0 stale=0 absent=0 unknown=0 EXIT=2 reason=no live Claude session found; pass --allow-none when none is expected')
  expect(result.status).toBe(2)
  expect(verdicts).toEqual(['self', 'census'])
})

it('--json prints one parseable object', () => {
  const result = run('--plugin', 'no-such-plugin-for-this-test', '--list', '--json')
  const parsed = JSON.parse(result.stdout)
  expect(parsed).toMatchObject({ plugin: 'no-such-plugin-for-this-test', expect: null, exitCode: result.status })
})
