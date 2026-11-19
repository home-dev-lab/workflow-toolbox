// The pilot and the two implementers are the long-running delegates: each tool round re-reads the
// whole context, so a delegate that inherits a large session window pays for it on every call.
// Their shipped definitions set `autoCompactWindow`, which Claude Code (>= 2.1.296) reads as a plain
// integer from 100000 to 1000000 and applies only when it is below the inherited window. A suffixed
// value such as `250k` is read as 250 and ignored, so the lock checks the plain-integer form.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const DELEGATES = [
  'plugin/agent-templates/pilot.md',
  'plugin/agents/wt-implementer-opus.md',
  'plugin/agents/wt-implementer-sonnet.md',
  'plugin/launch-agents/agents/pilot.md',
  'plugin/launch-agents/agents/wt-implementer-opus.md',
  'plugin/launch-agents/agents/wt-implementer-sonnet.md',
]

function frontmatter(source: string): string {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(source)
  return match ? match[1]! : ''
}

describe('long-running delegates set their own auto-compact window', () => {
  it.each(DELEGATES)('%s declares a plain-integer autoCompactWindow within 100000-1000000', (file) => {
    const front = frontmatter(readFileSync(join(REPO_ROOT, file), 'utf8'))
    const match = /^autoCompactWindow:[ \t]*(\S+)[ \t]*$/m.exec(front)
    expect(match, `${file} has no autoCompactWindow line in its frontmatter`).not.toBeNull()
    const raw = match![1]!
    expect(raw, `${file}: write the window as a plain integer, not ${raw}`).toMatch(/^\d+$/)
    const value = Number(raw)
    expect(value).toBeGreaterThanOrEqual(100000)
    expect(value).toBeLessThanOrEqual(1000000)
  })
})
