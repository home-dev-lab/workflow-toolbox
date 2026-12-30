// Integration: the exact command strings of plugin.json are run through a real `sh`, the way the host runs them.
import { rmSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import plugin from '../../../../plugin/.claude-plugin/plugin.json'
import { ANSWERS } from './helpers/word-gate-answers.js'
import { bashRegistrations, directCommand } from './helpers/word-gate-registrations.js'
import { GATED, type GatedHook } from './helpers/word-gate-table.js'
import { buildWorld, freshenCommit, repeatedJournal, run, type Answer, type RunOptions } from './helpers/word-gate-world.js'

const TIMEOUT = 60_000
const UNRELATED = 'git status --short'
let root = ''
beforeAll(() => { root = buildWorld() }, TIMEOUT)
afterAll(() => rmSync(root, { recursive: true, force: true }))

const registered = ({ event, hook }: GatedHook) =>
  bashRegistrations(plugin).find((entry) => entry.event === event && entry.hook === hook)!.command
const answerOf = ({ event, hook }: GatedHook) => ANSWERS[`${event} ${hook}`]!

function payload(entry: GatedHook, command: string, toolInput: Record<string, string> = {}) {
  return JSON.stringify({
    session_id: 'session-1', hook_event_name: entry.event, cwd: `${root}/project`, tool_name: 'Bash', tool_use_id: 'use-1',
    ...answerOf(entry).payload, tool_input: { command, ...toolInput }, tool_response: { stdout: '', stderr: '', interrupted: false },
  })
}

/** What the caller and the disk see. How many programs started is the one thing the gate may change. */
const seen = ({ status, stdout, stderr, journal, markers }: Answer) => ({ status, stdout, stderr, journal, markers })
const said = (answer: Answer) => [answer.stdout, answer.stderr, ...answer.journal, answer.markers ? 'marker' : ''].join('\n')

function bothWays(entry: GatedHook, input: string, options?: RunOptions) {
  return { direct: run(root, directCommand(entry.hook), input, options), gated: run(root, registered(entry), input, options) }
}

/** The hook was started behind its gate and answered exactly what it answers without one. */
function expectStartedAndSame(entry: GatedHook, input: string, options?: RunOptions) {
  const { direct, gated } = bothWays(entry, input, options)
  expect(seen(gated)).toEqual(seen(direct))
  expect(gated.starts).toBe(direct.starts)
  return direct
}

/** The gate started nothing, and the hook without it has nothing to say either. */
function expectNothingLost(entry: GatedHook, input: string) {
  const { direct, gated } = bothWays(entry, input)
  expect(gated).toMatchObject({ status: 0, stdout: '', stderr: '', starts: 0, markers: 0, journal: [] })
  expect(direct).toMatchObject({ status: 0, stdout: '', markers: 0 })
  expect(direct.journal.filter((row) => !row.includes(' silent'))).toEqual([])
}

const cut = (word: string, by: string) => word.slice(0, 1) + by + word.slice(1)

/** The same command spelled so that its word is not in the raw text, plus the upper-case spelling where case is folded. */
function hiddenSpellings(entry: GatedHook) {
  return entry.words.flatMap((word, index) => {
    const sample = entry.samples[index]!
    const plain = sample.replace(new RegExp(word.replace(/[$?.]/g, '\\$&'), 'i'), () => word)
    const spelled = ['""', "''", '\\', '\\\n'].map((by) => plain.replace(word, () => cut(word, by)))
    return entry.ignoreCase ? [...spelled, sample.toUpperCase()] : spelled
  })
}

describe.each(GATED)('$event $hook behind its gate', (entry) => {
  it('gives its own refusal or warning, through the registered command', () => {
    const { command, says, earlierFirings, posixOnly } = answerOf(entry)
    const input = payload(entry, command)
    freshenCommit(root)
    if (earlierFirings) run(root, directCommand(entry.hook), input)
    const direct = expectStartedAndSame(entry, input, { seed: earlierFirings ? repeatedJournal(root, earlierFirings) : {} })
    if (!posixOnly || process.platform !== 'win32') expect(said(direct)).toMatch(says)
  }, TIMEOUT)

  it('is started by each of its words', () => {
    for (const sample of entry.samples) expectStartedAndSame(entry, payload(entry, sample))
  }, TIMEOUT)

  it('is started when quotes, a backslash or a line continuation cut the word', () => {
    for (const command of hiddenSpellings(entry)) expectStartedAndSame(entry, payload(entry, command))
  }, TIMEOUT)

  it('answers the same on a command of several lines, a nested shell, and a word outside the command', () => {
    const { command } = answerOf(entry)
    expectStartedAndSame(entry, payload(entry, `echo first\n${command}\necho last`))
    expectStartedAndSame(entry, payload(entry, `bash -c '${command}'`))
    expectStartedAndSame(entry, payload(entry, `cat <<'EOF'\n${command}\nEOF`))
    expectStartedAndSame(entry, payload(entry, UNRELATED, { description: command }))
  }, TIMEOUT)

  it('is not started by a command that does not concern it', () => {
    expectNothingLost(entry, payload(entry, UNRELATED))
    expectNothingLost(entry, payload(entry, "sed -n '1,3p' \"a b.txt\" \\\n  | head"))
  }, TIMEOUT)

  it('is started on an empty payload and on broken JSON that holds its word', () => {
    expectStartedAndSame(entry, '')
    expectStartedAndSame(entry, payload(entry, answerOf(entry).command).slice(0, -20))
  }, TIMEOUT)

  it('decides nothing on broken JSON without its word, started or not', () => {
    expectNothingLost(entry, payload(entry, UNRELATED).slice(0, -20))
  }, TIMEOUT)
})
