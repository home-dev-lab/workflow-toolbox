// Integration: the real CLI, executable permissions, inherited stdio and Python launcher are the dependency under test.
import { spawn, spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const LAUNCHER = fileURLToPath(new URL('../../../../plugin/bin/wt-jdtls.mjs', import.meta.url))
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
const which = (name: string) => spawnSync('/bin/sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).stdout.trim()
function executable(file: string, body: string) { writeFileSync(file, body); chmodSync(file, 0o755) }
function frame(message: object) {
  const body = JSON.stringify({ jsonrpc: '2.0', ...message })
  return `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
}
function firstReply(text: string) { return JSON.parse(text.slice(text.indexOf('\r\n\r\n') + 4)) }
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'wt-jdtls-')); roots.push(root)
  const bin = join(root, 'bin'), record = join(root, 'record.json'); mkdirSync(bin)
  symlinkSync(which('cat'), join(bin, 'cat'))
  const jdk = (version: string) => {
    const home = join(root, 'jdks', version); mkdirSync(join(home, 'bin'), { recursive: true })
    executable(join(home, 'bin/java'), `#!/bin/sh\necho 'openjdk version "${version}"' >&2\nexit 0\n`)
    writeFileSync(join(home, 'release'), `JAVA_VERSION="${version}"\n`); return home
  }
  const upstream = () => {
    writeFileSync(join(bin, 'jdtls.py'), '')
    executable(join(bin, 'jdtls'), `import json, os, shutil, sys\njson.dump({"argv":sys.argv[1:],"JAVA_HOME":os.environ.get("JAVA_HOME")},open(${JSON.stringify(record)},"w"))\nshutil.copyfileobj(sys.stdin.buffer,sys.stdout.buffer)\nsys.exit(7)\n`)
  }
  const wrapper = (mode = 0o755) => {
    writeFileSync(join(bin, 'jdtls'), `#!/bin/sh\nprintf '{"argv":["%s"],"JAVA_HOME":"%s"}' "$*" "$JAVA_HOME" > '${record}'\ncat\nexit 5\n`)
    chmodSync(join(bin, 'jdtls'), mode)
  }
  const python = () => symlinkSync(which('python3'), join(bin, 'python3'))
  const env = (home: string) => ({ PATH: bin, JAVA_HOME: home, HOME: root, SDKMAN_DIR: join(root, 'no-sdkman') })
  const run = (home: string, input: string, args = ['-data', '/tmp/ws']) => spawnSync(process.execPath, [LAUNCHER, ...args], { env: env(home), input, encoding: 'utf8', timeout: 20_000 })
  return { root, bin, record, jdk, upstream, wrapper, python, env, run, readRecord: () => JSON.parse(readFileSync(record, 'utf8')) }
}

function registerLaunchCases() {
  it('starts upstream on PATH Java 21 while preserving child JAVA_HOME Java 17', () => {
    const f = fixture(); f.upstream(); f.python()
    const java17 = f.jdk('17.0.9'), java21 = f.jdk('21.0.9')
    symlinkSync(join(java21, 'bin/java'), join(f.bin, 'java'))
    const result = f.run(java17, 'Content-Length: 2\r\n\r\n{}')
    expect(result.stdout).toBe('Content-Length: 2\r\n\r\n{}'); expect(result.status).toBe(7)
    expect(f.readRecord()).toEqual({ argv: ['--java-executable', join(f.bin, 'java'), '-data', '/tmp/ws'], JAVA_HOME: java17 })
  })
  it('runs a wrapper unchanged despite a newer PATH java', () => {
    const f = fixture(); f.wrapper(); const java17 = f.jdk('17.0.9')
    symlinkSync(join(f.jdk('21.0.9'), 'bin/java'), join(f.bin, 'java'))
    expect(f.run(java17, '').status).toBe(5)
    expect(f.readRecord()).toEqual({ argv: ['-data /tmp/ws'], JAVA_HOME: java17 })
  })
}
function registerRefusalCases() {
  it('reports EACCES over the protocol when the wrapper cannot execute', () => {
    const f = fixture(); f.wrapper(0o644)
    const result = f.run(f.jdk('17.0.9'), frame({ id: 0, method: 'initialize', params: {} }) + frame({ method: 'exit' }))
    expect(result.status).toBe(1)
    expect(firstReply(result.stdout)).toMatchObject({ id: 0, error: { message: expect.stringMatching(/^wt-jdtls: could not start .*EACCES/), data: { retry: false } } })
    expect(result.stderr.trimEnd().split('\n')).toHaveLength(1)
  })
  it('refuses missing Python without starting upstream', () => {
    const f = fixture(); f.upstream()
    const result = f.run(f.jdk('21.0.9'), frame({ id: 0, method: 'initialize', params: {} }) + frame({ method: 'exit' }))
    expect(result.status).toBe(1)
    expect(firstReply(result.stdout)).toMatchObject({ id: 0, error: { message: expect.stringContaining('no `python3` was found on PATH') } })
    expect(() => readFileSync(f.record)).toThrow()
  })
  it('refuses unknown argv with exact diagnostic and exit 2 without starting jdtls', () => {
    const f = fixture(); f.upstream(); f.python()
    const result = f.run(f.jdk('21.0.9'), frame({ id: 0, method: 'initialize', params: {} }) + frame({ method: 'exit' }), ['--bogus'])
    expect(result.status).toBe(2)
    expect(result.stderr.trimEnd().split('\n')).toEqual(['wt-jdtls: unknown argument --bogus; run `node wt-jdtls.mjs --help` for the options it passes to jdtls.'])
    expect(firstReply(result.stdout)).toMatchObject({ id: 0, error: { message: expect.stringContaining('unknown argument --bogus') } })
    expect(() => readFileSync(f.record)).toThrow()
  })
}
describe.skipIf(process.platform === 'win32')('real jdtls launcher', () => {
  registerLaunchCases(); registerRefusalCases()
  it('exits on notification while stdin remains open', async () => {
    const f = fixture(), child = spawn(process.execPath, [LAUNCHER, '--bogus'], { env: f.env(''), stdio: ['pipe', 'pipe', 'pipe'] })
    const code = new Promise<number | null>(resolve => child.once('exit', resolve))
    child.stdin.write(frame({ method: 'exit' })); expect(await code).toBe(2); child.stdin.destroy()
  })
})
