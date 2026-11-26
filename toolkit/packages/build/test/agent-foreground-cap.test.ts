import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const DIRS = ['plugin/agent-templates', 'plugin/agents', 'plugin/launch-agents/agents']
const DUTY = 'Never run a foreground tool call longer than 5 minutes.'
const ASYNC_DUTY = 'Run anything longer in the background (a background Bash command or a Monitor on its end line), end your turn, and resume on the completion notification.'

function definitions(): Array<{ file: string; text: string; front: string }> {
  return DIRS.flatMap((dir) => readdirSync(join(ROOT, dir))
    .filter((name) => name.endsWith('.md'))
    .map((name) => {
      const file = `${dir}/${name}`
      const text = readFileSync(join(ROOT, file), 'utf8')
      return { file, text, front: /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? '' }
    }))
}

// An absent allow-list inherits Bash; explicit read-only/tool-less lists do not.
function allowsBash(front: string): boolean {
  const tools = /^tools:[ \t]*([^\n]*(?:\n[ \t]+[^\n]*)*)/m.exec(front)?.[1]
  const denied = /^disallowedTools:[ \t]*([^\n]*(?:\n[ \t]+[^\n]*)*)/m.exec(front)?.[1] ?? ''
  return !/\bBash\b|\*/.test(denied) && (tools === undefined || /\bBash\b|\*/.test(tools))
}

function unsafeWait(text: string): boolean {
  const flat = text.replace(/\s+/g, ' ')
  return /(?:prefer|first choice[^.]*:|use a)\s*(?:a )?bounded foreground poll/i.test(flat)
    || /(?:foreground or background|foreground[^.]{0,80}(?:cap|timeout|wait))[^.]{0,80}\b(?:[6-9]|[1-9]\d+)\s*min/i.test(flat)
    || /foreground[^\n]{0,80}hard cap[^\n]{0,40}\b(?:[6-9]|[1-9]\d+)\s*min/i.test(flat)
    || [...flat.matchAll(/foreground[^.!?]{0,80}?(\d+(?:\.\d+)?)\s*(minutes?|seconds?)\b/gi)]
      .some(([, amount, unit]) => Number(amount) > (unit?.toLowerCase().startsWith('minute') ? 5 : 300))
    || [...flat.matchAll(/foreground[^.]{0,100}timeout:\s*(\d+)/gi)]
      .some(([, milliseconds]) => Number(milliseconds) > 300_000)
}

describe('long-running agent foreground cap', () => {
  const family = definitions().filter(({ front }) => allowsBash(front))

  it('discovers a nonempty Bash-capable family', () => {
    expect(family.length).toBeGreaterThan(0)
  })

  it.each(family)('$file carries the foreground cap and completion duty', ({ file, text }) => {
    const flat = text.replace(/\s+/g, ' ')
    expect(flat, `${file} is missing the five-minute foreground duty`).toContain(DUTY)
    expect(flat, `${file} is missing the background completion duty`).toContain(ASYNC_DUTY)
  })

  it.each(family)('$file never recommends an overlong foreground wait', ({ text }) => {
    expect(unsafeWait(text)).toBe(false)
  })
})

describe('foreground cap family and wait matching', () => {
  it('recognizes inherited tools and excludes explicit read-only or tool-less agents', () => {
    expect(allowsBash('name: inherited')).toBe(true)
    expect(allowsBash('tools: Bash, Read')).toBe(true)
    expect(allowsBash('tools: *')).toBe(true)
    expect(allowsBash('tools:\n  - Read\n  - Bash')).toBe(true)
    expect(allowsBash('tools: Read, Grep, Glob, ObserverReport')).toBe(false)
    expect(allowsBash('tools: []')).toBe(false)
    expect(allowsBash('disallowedTools: Bash')).toBe(false)
    expect(allowsBash('disallowedTools: *')).toBe(false)
    expect(allowsBash('disallowedTools:\n  - Bash')).toBe(false)
  })

  it.each([
    'Prefer a bounded foreground poll.',
    'First choice for a wait: a bounded foreground poll in your turn.',
    'Every wait, foreground or background, is bounded at 55 minutes.',
    'Keep the call in the FOREGROUND with a HARD CAP (e.g. 30 min).',
    'Run in the foreground with timeout: 600000.',
    'Run in the foreground with timeout: 300001.',
    'Wait in the foreground for 5.5 minutes.',
    'A foreground poll can take 301 seconds.',
  ])('rejects contradictory guidance: %s', (text) => {
    expect(unsafeWait(text)).toBe(true)
  })

  it('allows five-minute foreground calls and 55-minute background waits', () => {
    expect(unsafeWait(`${DUTY} Background waits are bounded at 55 minutes.`)).toBe(false)
    expect(unsafeWait('A foreground attempt uses timeout: 300000 or less.')).toBe(false)
    expect(unsafeWait('A foreground poll is capped at 300 seconds.')).toBe(false)
  })
})
