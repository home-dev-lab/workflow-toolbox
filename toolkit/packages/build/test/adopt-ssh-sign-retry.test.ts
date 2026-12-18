import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it } from 'vitest'
import { retryInvocation } from './helpers/ssh-sign-retry-unit.js'
import { privateAdoptCli, privateAdoptEnv } from './helpers/private-adopt-cli.js'
// @ts-expect-error shared runtime source-function adapter
import { sourceFunctions } from '../../../test-support/source-functions.mjs'

const SOURCE = fileURLToPath(new URL('../../../../plugin/bin/lib/host/wt-ssh-sign-retry.mjs', import.meta.url))
const SIGN = ['-Y', 'sign', '-n', 'git', '-f', 'fake public key', '-']
const PAYLOAD = Buffer.from([0, 255, 13, 10, 120])
const ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function adoptionFixture() {
  const root = mkdtempSync(join(tmpdir(), 'ssh-adopt-unit-')); roots.push(root)
  const env = privateAdoptEnv(root, { CLAUDE_PLUGIN_ROOT: join(ROOT, 'plugin'),
    GIT_CONFIG_GLOBAL: join(root, 'gitconfig') })
  const target = join(env.HOME!, '.workflow-toolbox/ssh-sign-retry/wt-ssh-sign-retry.mjs')
  return { root, env, target }
}

it('all and ordinary script adoption never install or configure the optional wrapper', () => {
  const f = adoptionFixture()
  for (const set of ['all', 'scripts']) {
    const result = privateAdoptCli(process.execPath, [join(ROOT, 'plugin/skills/adopt/scripts/install.mjs'),
      '--set', set, '--install', '--global'], { cwd: f.root, env: f.env, encoding: 'utf8' })
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(existsSync(f.target)).toBe(false)
    expect(existsSync(f.env.GIT_CONFIG_GLOBAL!)).toBe(false)
  }
})

it('refresh-only never creates the wrapper or sets git config', () => {
  const f = adoptionFixture()
  const result = privateAdoptCli(process.execPath, [join(ROOT, 'plugin/skills/adopt/scripts/install.mjs'),
    '--set', 'ssh-sign-retry', '--install', '--global', '--refresh-only'], { cwd: f.root, env: f.env, encoding: 'utf8' })
  expect(result.status, result.stdout + result.stderr).toBe(0)
  expect(existsSync(f.target)).toBe(false)
  expect(existsSync(f.env.GIT_CONFIG_GLOBAL!)).toBe(false)
})

it.each([0, 1, 2, 3])('sign with %i initial failures: bounded retries and uncontaminated output', async (failures) => {
  const result = await retryInvocation(SIGN, failures)
  expect(result.calls, 'a third signing attempt must never happen').toHaveLength(Math.min(failures + 1, 2))
  expect(result.status, result.stderr.toString()).toBe(failures >= 2 ? 23 : 0)
  expect(result.stdout).toEqual(failures >= 2 ? Buffer.alloc(0) : Buffer.from([83, 73, 71, 0, 255, 10]))
  expect(result.stderr.toString().match(/retrying because/g) ?? []).toHaveLength(Math.min(failures, 1))
  expect(result.delays).toEqual(failures ? [1000] : [])
  for (const call of result.calls) {
    expect(call.args).toEqual(SIGN)
    expect(call.input).toBe('AP8NCng=')
  }
})

it('verify executes once and preserves binary stdin, stdout, stderr and exit code', async () => {
  const args = ['-Y', 'verify', '-n', 'git', 'space and $shell; characters']
  const result = await retryInvocation(args, 3)
  expect(result.status).toBe(23)
  expect(result.calls).toEqual([{ args, input: 'AP8NCng=' }])
  expect(result.stdout).toEqual(Buffer.from('FAILED-OUTPUT'))
  expect(result.stderr).toEqual(Buffer.from('No private key found for public key\n'))
})

it.each(['No private key found', 'communication with agent failed', 'agent refused', 'agent not present'])('retries matched diagnostic: %s', async (message) => {
  const result = await retryInvocation(SIGN, 1, message)
  expect(result.status, result.stderr.toString()).toBe(0)
  expect(result.calls).toHaveLength(2)
  expect(result.stderr.toString()).toContain(`retrying because ${message} (attempt 2/2 in 1s)`)
  expect(result.delays).toEqual([1000])
})

it.each(['agent contains no identities', 'bad key format', 'permission denied'])('does not retry unmatched diagnostic: %s', async (message) => {
  const result = await retryInvocation(SIGN, 3, message)
  expect(result.status).toBe(23)
  expect(result.calls).toHaveLength(1)
  expect(result.stderr).toEqual(Buffer.from(message + '\n'))
  expect(result.stdout).toEqual(Buffer.alloc(0))
  expect(result.delays).toEqual([])
})

it.each([['-Y', 'find-principals'], ['-Y', 'check-novalidate'], ['-l'], ['-Y', 'verify']])('passes through %j once with binary output', async (...args) => {
  const result = await retryInvocation(args)
  expect(result.status).toBe(0)
  expect(result.calls).toEqual([{ args, input: 'AP8NCng=' }])
  expect(result.stdout).toEqual(Buffer.from([83, 73, 71, 0, 255, 10]))
  expect(result.stderr).toEqual(Buffer.from([79, 75, 0, 255, 10]))
})

it('does not retry an ambiguous vector with multiple operations', async () => {
  const result = await retryInvocation(['-Y', 'verify', '-Y', 'sign'], 3)
  expect(result.status).toBe(23)
  expect(result.calls).toHaveLength(1)
  expect(result.stdout).toEqual(Buffer.from('FAILED-OUTPUT'))
})

it.each([
  ['-Y', 'sign', '-Yverify'], ['-Ysign', '-Yverify'], ['--', '-Y', 'sign'],
  ['-f', '-Y', 'sign'], ['-n', '-Y', 'sign'], ['-Y', 'sign', '-l'],
])('review: passes ambiguous or non-signing option vector %j once', async (...args) => {
  const result = await retryInvocation(args, 3)
  expect(result.status).toBe(23)
  expect(result.calls).toHaveLength(1)
  expect(result.stdout).toEqual(Buffer.from('FAILED-OUTPUT'))
  expect(result.stderr).toEqual(Buffer.from('No private key found for public key\n'))
})

it('review: attached signing operation retries and replays input', async () => {
  const result = await retryInvocation(['-qYsign', '-n', 'git', '-fkey', '-'], 1)
  expect(result.status).toBe(0)
  expect(result.calls).toHaveLength(2)
  expect(new Set(result.calls.map((call) => call.input)).size).toBe(1)
})

it.each([['named-file'], ['a', 'b'], ['--', 'named-file'], ['-', '-'], ['--', '-', '-']])('r3: named-file signing %j executes once without repeating side effects', async (...operands) => {
  const args = ['-Y', 'sign', '-f', 'fake key', '-n', 'git', ...operands]
  const result = await retryInvocation(args, 3, 'agent refused')
  expect(result.calls).toHaveLength(1)
  expect(result.status).toBe(23)
  expect(result.stdout).toEqual(Buffer.from('FAILED-OUTPUT'))
  expect(result.stderr).toEqual(Buffer.from('agent refused\n'))
})

function streamFixture() {
  const events: unknown[] = [], stdout: Buffer[] = [], stderr: Buffer[] = []
  const stdin = Object.assign(new EventEmitter(), { readableEnded: false,
    pipe: (destination: { write(bytes: Buffer): void }) => {
      events.push(['pipe', destination]); stdin.on('data', destination.write)
    },
    unpipe: (destination: { write(bytes: Buffer): void }) => {
      events.push(['unpipe', destination]); stdin.removeListener('data', destination.write)
    },
    pause: () => { events.push('pause') } })
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(),
    stdin: Object.assign(new EventEmitter(), {
      write: (bytes: Buffer) => { events.push(['write', Buffer.from(bytes)]) },
      end: () => { events.push('end') }, destroy: () => { events.push('destroy') },
    }) })
  const runtime = { stdin, platform: 'linux', pid: 42, exitCode: undefined as number | undefined,
    env: {}, on() {}, removeListener() {}, kill() {},
    stdout: { write: (bytes: Buffer) => { stdout.push(Buffer.from(bytes)) } },
    stderr: { write: (bytes: Buffer) => { stderr.push(Buffer.from(bytes)); events.push('stderr') } } }
  const spawn = (file: string, args: string[], options: object) => {
    events.push(['spawn', file, args, options])
    if ('stdio' in options && options.stdio === 'inherit') {
      child.stdout.on('data', runtime.stdout.write); child.stderr.on('data', runtime.stderr.write)
    }
    return child
  }
  const functions = sourceFunctions(SOURCE, ['signingOption', 'stdinOperands', 'signingArguments', 'mirrorExit',
    'passThrough', 'forwardInput', 'signAttempt'], { process: runtime, spawn })
  return { events, stdout, stderr, stdin, child, runtime, functions }
}

it.each([
  { args: ['-Y', 'sign', '-Yverify'], stdout: 'verify output', stderr: 'No private key found\n' },
  { args: ['-Y', 'sign', '-f', 'missing fake key', '-n', 'git', 'named-file'], stdout: '', stderr: 'missing fake key\n' },
])('review: $args exits without stdin EOF', ({ args, stdout, stderr }) => {
  const f = streamFixture()
  expect(f.functions.signingArguments(args)).toBe(false)
  f.functions.passThrough('/sealed/ssh-keygen', args)
  expect(f.events).toEqual([['spawn', '/sealed/ssh-keygen', args, { stdio: 'inherit' }]])
  // Inherited streams belong to the child; no parent stdin read or pipe is permitted.
  f.child.stdout.emit('data', Buffer.from(stdout)); f.child.stderr.emit('data', Buffer.from(stderr))
  f.child.emit('close', 23, null)
  expect(f.stdin.readableEnded).toBe(false)
  expect(f.runtime.exitCode).toBe(23)
  expect(Buffer.concat(f.stdout).toString()).toBe(stdout)
  expect(Buffer.concat(f.stderr).toString()).toBe(stderr)
})

it('review: child starts before stdin EOF and receives the subsequent binary input', async () => {
  const f = streamFixture(), input: Buffer[] = []
  const pending = f.functions.signAttempt('/sealed/ssh-keygen', SIGN, input)
  expect(f.events).toEqual([['spawn', '/sealed/ssh-keygen', SIGN, { stdio: ['pipe', 'pipe', 'pipe'] }],
    ['write', Buffer.alloc(0)], ['pipe', f.child.stdin]])
  f.stdin.emit('data', PAYLOAD)
  expect(input).toEqual([Buffer.from([0, 255, 13, 10, 120])])
  expect(f.events.at(-1)).toEqual(['write', Buffer.from([0, 255, 13, 10, 120])])
  f.child.emit('close', 0, null)
  expect(await pending).toEqual({ code: 0, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) })
  expect(f.events.slice(-3)).toEqual([['unpipe', f.child.stdin], 'pause', 'destroy'])
  expect(f.stdin.listenerCount('data')).toBe(0)
})

it('review: child stderr is visible before child closure', async () => {
  const f = streamFixture()
  const pending = f.functions.signAttempt('/sealed/ssh-keygen', SIGN, [])
  f.child.stderr.emit('data', Buffer.from('bad key format\n'))
  expect(Buffer.concat(f.stderr).toString()).toBe('bad key format\n')
  expect(f.events.at(-1)).toBe('stderr')
  f.child.emit('close', 23, null)
  expect(await pending).toEqual({ code: 23, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.from('bad key format\n') })
})
