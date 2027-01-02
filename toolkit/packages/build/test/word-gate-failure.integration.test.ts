// Integration: a real `sh` meets a gate file that is missing, unreadable or damaged, which no in-process double can show.
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import manifest from '../../../../plugin/.claude-plugin/plugin.json'
import { gatedCommand, bashRegistrations } from './helpers/word-gate-registrations.js'
import { GATED } from './helpers/word-gate-table.js'
import { buildWorld, PLUGIN, run, stubPlugin } from './helpers/word-gate-world.js'

const TIMEOUT = 60_000
const HOOK = 'wt-stub-hook.mjs'
const WORDS = { hook: HOOK, words: ['push'] }
const UNRELATED = '{"tool_name":"Bash","tool_input":{"command":"ls"}}'
let root = ''
beforeAll(() => { root = buildWorld() }, TIMEOUT)
afterAll(() => rmSync(root, { recursive: true, force: true }))

const replaceWith = (text: string) => (gate: string) => writeFileSync(gate, text)
const shipped = () => readFileSync(join(PLUGIN, 'bin/wt-word-gate.sh'), 'utf8')

/** Each leaves the gate unable to decide. A file mode means nothing to root or on Windows: the hook then starts, or the gate works. */
const DAMAGE: [name: string, damage: (gate: string) => void][] = [
  ['missing', (gate) => rmSync(gate)],
  ['a directory', (gate) => { rmSync(gate); mkdirSync(gate) }],
  ['empty', replaceWith('')],
  ['cut in the middle', (gate) => replaceWith(shipped().slice(0, Math.floor(shipped().length * 0.7)))(gate)],
  ['cut inside a quoted text', (gate) => replaceWith(shipped().slice(0, shipped().indexOf("printf '%s") + 9))(gate)],
  ['not a shell script', replaceWith(') ( ;; "\n')],
  ['a conflict left by a merge', (gate) => replaceWith(`<<<<<<< ours\n${shipped()}\n>>>>>>> theirs\n`)(gate)],
]

const STARTED = { status: 7, starts: 1 }
const stubRun = (command: string, input: string, damage: (gate: string) => void = () => {}, env = {}) => {
  const plugin = stubPlugin(root, command.match(/wt-[\w-]+-hook\.mjs/)![0])
  damage(join(plugin, 'bin/wt-word-gate.sh'))
  return run(root, command, input, { plugin, env })
}

describe('a gate file that cannot decide', () => {
  it.each(DAMAGE)('starts the hook with its whole payload when it is %s', (_name, damage) => {
    const answer = stubRun(gatedCommand(WORDS), UNRELATED, damage)
    expect(answer).toMatchObject({ ...STARTED, stdout: UNRELATED })
    expect(answer.stderr).toContain('said')
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('starts the hook when it cannot be read', () => {
    expect(stubRun(gatedCommand(WORDS), UNRELATED, (gate) => chmodSync(gate, 0))).toMatchObject({ ...STARTED, stdout: UNRELATED })
  })

  it('works the same without its executable bit', () => {
    const plain = (gate: string) => chmodSync(gate, 0o644)
    expect(stubRun(gatedCommand(WORDS), UNRELATED, plain)).toMatchObject({ status: 0, starts: 0, stdout: '' })
    expect(stubRun(gatedCommand(WORDS), 'git push', plain)).toMatchObject({ ...STARTED, stdout: 'git push' })
  })

  it('never blocks a call: every registered command starts its hook when the gate is gone', () => {
    const gated = bashRegistrations(manifest).filter(({ command }) => command.includes('wt-word-gate.sh'))
    expect(gated).toHaveLength(GATED.length)
    for (const { command } of gated) {
      expect(stubRun(command, UNRELATED, (gate) => rmSync(gate)), command).toMatchObject({ ...STARTED, stdout: UNRELATED, stderr: 'said\n' })
    }
  }, TIMEOUT)

  it('starts the hook when a program the gate needs cannot run', () => {
    const broken = (name: string) => writeFileSync(join(root, 'bin', name), '#!/bin/sh\nexit 3\n', { mode: 0o755 })
    // Set inside the shell: the `sh` of Git for Windows puts its own programs before the PATH it is given.
    const brokenRun = (input: string) => stubRun(`PATH="$(pwd)/../bin:$PATH"; export PATH; ${gatedCommand(WORDS)}`, input)
    try {
      broken('sed')
      expect(brokenRun("echo 'x'")).toMatchObject({ ...STARTED, stdout: "echo 'x'" })
      broken('cat')
      expect(brokenRun(UNRELATED)).toMatchObject(STARTED)
    } finally {
      for (const name of ['sed', 'cat']) rmSync(join(root, 'bin', name), { force: true })
    }
  })

  it('starts the hook when the registration names no word', () => {
    expect(stubRun(gatedCommand({ hook: HOOK, words: [] }), UNRELATED)).toMatchObject({ ...STARTED, stdout: UNRELATED })
  })
})

describe('what the hook receives behind the gate', () => {
  it('is the payload byte for byte: size, final newlines, percent signs and backslashes', () => {
    const payload = `git push ${'é%s\\n\\\\ "x" '.repeat(20_000)}\n\n`
    expect(stubRun(gatedCommand(WORDS), payload)).toMatchObject({ ...STARTED, stdout: payload })
  })

  it('leaves the variables of the caller out of the decision', () => {
    const env = { wt_words: 'ls', wt_fold: '1', wt_payload: 'push', wt_plain: 'push', wt_gate: '/nonexistent' }
    expect(stubRun(gatedCommand(WORDS), UNRELATED, undefined, env)).toMatchObject({ status: 0, starts: 0 })
  })
})

describe('the consent gate, which refuses on its own error', () => {
  const consent = bashRegistrations(manifest).find(({ hook }) => hook === 'wt-lane-consent-gate-hook.mjs')!
  const call = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'opencode run --model openai/gpt-5.4 x < /dev/null' } })

  it('still refuses when the gate file is gone', () => {
    const command = consent.command.replace('/bin/wt-word-gate.sh', '/bin/absent-gate.sh')
    expect(run(root, command, call).stdout).toContain('"permissionDecision":"deny"')
  })

  it('still refuses when it fails itself, behind the gate', () => {
    const answer = run(root, consent.command, call, { env: { WT_LANE_CONSENT_GATE_SELF_TEST: consent.hook } })
    expect(answer.stdout).toContain('"permissionDecision":"deny"')
  })
})
