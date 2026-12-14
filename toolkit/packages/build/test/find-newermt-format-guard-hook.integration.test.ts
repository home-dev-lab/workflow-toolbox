// Integration: native parser execution retains the original pathological-input wall-clock bound.
import { expect, it } from 'vitest'
// @ts-expect-error test-only isolated module adapter
import { runPlugin } from '../../../test-support/in-process-plugin.mjs'

function bashChain(levels: number) {
  let script = 'find . -newermt yesterday'
  for (let level = 0; level < levels; level++) script = `bash -c ${JSON.stringify(script)}`
  return script
}

it.each([
  { label: 'balanced substitutions', command: `${'$('.repeat(3000)}find . -newermt 2026-10-01${')'.repeat(3000)}` },
  { label: 'unclosed quoted substitutions', command: `find . -newermt 2026-10-01 ${'"$('.repeat(20000)}` },
  { label: 'quoted substitutions with no closing quote', command: `find . -newermt 2026-10-01 ${'"$(a)'.repeat(20000)}` },
  { label: 'deep -c scripts', command: bashChain(14) },
])('finishes fast on pathological $label', ({ command }) => {
  const started = performance.now()
  const result = runPlugin(new URL('../../../../plugin/bin/wt-find-newermt-format-guard-hook.mjs', import.meta.url),
    { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } }) })
  expect(performance.now() - started).toBeLessThan(5000)
  expect(result.status).toBe(0)
  expect(result.stdout.includes('"deny"')).toBe(false)
})
