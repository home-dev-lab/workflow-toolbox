// Real POSIX descendant pipe ownership is the subject; the pre-existing opt-in host probe remains opt-in.
import { spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { fileURLToPath } from 'node:url'
// @ts-expect-error ESM runtime module
import { inspectProcess, sameIdentity } from '../../../../plugin/bin/lib/lane-supervisor-core.mjs'
const roots: string[] = []
type Identity = { pid: number, argv: string[], startTime: number }
function identities(root: string): Identity[] {
  try { return readFileSync(join(root, 'fixture.pids'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) } catch { return [] }
}
afterEach(async () => {
  for (const root of roots.splice(0)) {
    const captured = identities(root)
    for (const identity of captured) if (sameIdentity(identity, inspectProcess(identity.pid, { recordedArgv: identity.argv }))) {
      try { process.kill(identity.pid, 'SIGKILL') } catch {}
    }
    const deadline = Date.now() + 5000
    let survivors = captured.filter(identity => sameIdentity(identity, inspectProcess(identity.pid, { recordedArgv: identity.argv })))
    while (survivors.length && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25))
      survivors = survivors.filter(identity => sameIdentity(identity, inspectProcess(identity.pid, { recordedArgv: identity.argv })))
    }
    rmSync(root, { recursive: true, force: true })
    expect(survivors, 'envelope fixture leaked child pids').toEqual([])
  }
})
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'envelope-reap-integration-')); roots.push(root)
  mkdirSync(join(root, 'config')); mkdirSync(join(root, 'bin'))
  const recorder = join(root, 'record.mjs'), stub = join(root, 'bin/opencode')
  const identity = new URL('../../../../plugin/bin/lib/lane-supervisor-core.mjs', import.meta.url).href
  writeFileSync(recorder, `import {appendFileSync} from 'node:fs';import {inspectProcess} from ${JSON.stringify(identity)};const value=inspectProcess(Number(process.argv[2]));if(value)appendFileSync(${JSON.stringify(join(root, 'fixture.pids'))},JSON.stringify(value)+'\n')`)
  writeFileSync(stub, [
    '#!/usr/bin/env bash',
    'if [ "$1" = "--version" ]; then echo "fixture-1"; exit 0; fi',
    'if [ "$1" = "--pure" ]; then echo "[{\\"name\\":\\"workflow-toolbox-allowed-sentinel\\"}]"; exit 0; fi',
    'if [ "$1" = "debug" ] && [ "$2" = "skill" ]; then echo "[]"; exit 0; fi',
    'if [ "$1" != "run" ]; then echo "openai/gpt-5.4"; exit 0; fi',
    `${JSON.stringify(process.execPath)} ${JSON.stringify(recorder)} $$`, 'sleep 120 &',
    `${JSON.stringify(process.execPath)} ${JSON.stringify(recorder)} $!`, 'echo "child started"', 'exec sleep 120',
  ].join('\n'))
  chmodSync(stub, 0o755)
  writeFileSync(join(root, 'tasks.json'), JSON.stringify([{ id: 'reap', prompt: 'hi' }]))
  return root
}
it.skip('completes its timeout even when a descendant holds the child stdout pipe [host probe excluded from default suite: requires real POSIX process-group scheduling]', () => {
  const root = fixture(), started = Date.now()
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('../../../../plugin/bin/wt-opencode-envelope.mjs', import.meta.url)), join(root, 'tasks.json'), '--dir', root, '--timeout-sec', '3'], {
    encoding: 'utf8', timeout: 30000, env: { ...process.env, CLAUDE_CONFIG_DIR: join(root, 'config'), WT_OPENCODE_ENVELOPE_ADMISSION: undefined, PATH: `${join(root, 'bin')}:${process.env.PATH ?? ''}` },
  })
  expect(result.status).toBe(0)
  expect(Date.now() - started).toBeLessThan(25000)
  expect(result.stdout).toMatch(/^MANIFEST: /m)
  const manifest = /^MANIFEST: ([^\s]+)/m.exec(result.stdout)?.[1]
  expect(manifest).toBeDefined(); expect(existsSync(manifest!)).toBe(true)
  const content = JSON.parse(readFileSync(manifest!, 'utf8'))
  expect(content.tasks).toHaveLength(1)
  if (process.platform !== 'win32') expect(typeof content.tasks[0].reaped).toBe('number')
})
