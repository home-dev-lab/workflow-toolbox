// The hooks a Bash call reaches, against the one table that says which start on which words and which always start.
// A word missing from an entry is a refusal lost in silence, so plugin.json and the table are held together both ways.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { ALWAYS_STARTS, GATED } from './helpers/word-gate-table.js'
import { directCommand, gatedCommand, reachesBash, registrationProblems } from './helpers/word-gate-registrations.js'

const plugin = (file: string) => readFileSync(fileURLToPath(new URL(`../../../../plugin/${file}`, import.meta.url)), 'utf8')
const manifest = () => JSON.parse(plugin('.claude-plugin/plugin.json'))
const withHook = (matcher: string | undefined, command: string) => {
  const changed = manifest()
  changed.hooks.PreToolUse.push({ ...(matcher === undefined ? {} : { matcher }), hooks: [{ type: 'command', command }] })
  return registrationProblems(changed)
}

it('every hook a Bash call reaches is gated on the words of the table, or listed as always starting', () => {
  expect(registrationProblems(manifest())).toEqual([])
})

it.each(['Bash', 'Bash|Monitor', 'mcp__.*|Bash', '.*', '*', '', undefined])('a new hook with matcher %j that is neither gated nor listed is a problem', (matcher) => {
  expect(withHook(matcher, directCommand('wt-brand-new-hook.mjs'))).toEqual([expect.stringMatching(/wt-brand-new-hook\.mjs: neither gated .* nor listed/)])
})

it('a new hook that no Bash call reaches is not asked for', () => {
  expect(withHook('Edit|Write', directCommand('wt-brand-new-hook.mjs'))).toEqual([])
  expect(reachesBash('BashOutput')).toBe(false)
})

it('a changed word, a dropped row and a stale row are each a problem', () => {
  const [first, ...others] = GATED
  expect(registrationProblems(manifest(), [{ ...first!, words: ['other'] }, ...others])).toEqual([expect.stringContaining('not the gated form')])
  expect(registrationProblems(manifest(), others)).toEqual([expect.stringContaining('neither gated')])
  expect(registrationProblems(manifest(), GATED, [...ALWAYS_STARTS, { event: 'PreToolUse', matcher: 'Bash', hook: 'wt-gone-hook.mjs', reason: 'x' }]))
    .toEqual([expect.stringContaining('in the table but not registered')])
})

it('a gated command reaches Bash and Monitor calls only, which Windows never runs through PowerShell', () => {
  for (const { matcher, hook } of GATED) expect(matcher.split('|').every((tool) => ['Bash', 'Monitor'].includes(tool)), hook).toBe(true)
})

it('every word can be found by the gate and written between single quotes', () => {
  for (const { hook, words, ignoreCase } of GATED) {
    for (const word of words) expect(word, hook).toMatch(ignoreCase ? /^[a-z0-9_.-]+$/ : /^[\w./$?-]+$/)
  }
})

// A sample holding a second word would start the hook through that word, and its own could be dropped unseen.
it.each(GATED)('$event $hook has one sample per word, holding no other word', ({ words, ignoreCase, samples }) => {
  const held = samples.map((sample) => words.filter((word) => (ignoreCase ? sample.toLowerCase() : sample).includes(word)))
  expect(held).toEqual(words.map((word) => [word]))
})

it.each(GATED)('$event $hook still has the trigger its words were judged from', ({ proof }) => {
  expect(proof.length).toBeGreaterThan(0)
  for (const [file, text] of proof) expect(plugin(`bin/${file}`), `${file} changed: judge its words again`).toContain(text)
})

it('every hook that always starts says why', () => {
  for (const { hook, reason } of ALWAYS_STARTS) expect(reason.length, hook).toBeGreaterThan(20)
})

it('the gate is a plain sh file whose last line is its only call, and the command names it in the one form', () => {
  const gate = plugin('bin/wt-word-gate.sh')
  expect(gate).toMatch(/^#!\/bin\/sh\n/)
  expect(gate).not.toContain('\r')
  expect(gate.trimEnd().split('\n').at(-1)).toBe('wt_word_gate "$@"')
  expect(gatedCommand({ hook: 'wt-x-hook.mjs', words: ['a', 'b'] })).toBe('set -- node "${CLAUDE_PLUGIN_ROOT}/bin/wt-x-hook.mjs"; ' +
    'wt_words=\'a|b\'; wt_fold=; wt_gate="${CLAUDE_PLUGIN_ROOT}/bin/wt-word-gate.sh"; ' +
    '[ -f "$wt_gate" ] && [ -r "$wt_gate" ] && command . "$wt_gate"; exec "$@"')
})
