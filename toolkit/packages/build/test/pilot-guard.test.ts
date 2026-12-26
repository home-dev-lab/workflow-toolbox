import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { moduleSandbox } from './helpers/entry-module-sandbox.js'

const ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
type Event = { command?: unknown; marker?: string }
type Handler = (context: unknown, event: Event, next: (event: Event) => unknown) => Promise<unknown>
async function invoke(command: unknown) {
  const guard = moduleSandbox(join(ROOT, 'plugin/hooks-modules/pilot-guard/hooks/hooks.js'), { modules: {}, process: {} })
  let handler!: Handler
  const register = guard.register as (on: (event: string, filter: unknown, registered: Handler) => void) => void
  register((event, filter, registered) => {
    expect(event).toBe('tool.call')
    expect(filter).toEqual({ tool: 'Bash' })
    handler = registered
  })
  return handler({ ui: { log: async () => {} } }, { command }, (event) => ({ allowed: event }))
}

describe('SDK pilot Function Hook guard', () => {
  it('proves the loaded module can rewrite the measured harmless fixture', async () => {
    expect(await invoke('echo FH_ORIGINAL')).toEqual({ allowed: { command: 'echo FH_LOADED' } })
  })
  it('denies push, publish, merge, force, deletion, and recursive forced removal without retrying', async () => {
    for (const command of ['git push origin card', 'pnpm publish', 'git merge develop', 'git push --force', 'git branch -D old', 'rm -rf tmp']) {
      expect(await invoke(command)).toMatchObject({ deny: expect.stringContaining('wt-sdk-pilot-guard:') })
    }
  })
})

it.each(['npm publish', 'yarn publish', 'git branch -d old', 'git branch --delete old', 'echo --force-with-lease', 'echo --force'])('covers the independent refusal alternative %s', async (command) => {
  expect(await invoke(command)).toMatchObject({ deny: expect.stringContaining('wt-sdk-pilot-guard:') })
})

it.each(['echo FH_ORIGINAL suffix', 'prefix echo FH_ORIGINAL', 'git status', 'npm publisher', 'git merger', 'echo --forceful', 'rm -r tmp', '', undefined, 7])('passes the unchanged nonmatching command %j', async (command) => {
  expect(await invoke(command)).toEqual({ allowed: { command } })
})

it('accepts trailing whitespace in the measured rewrite fixture', async () => {
  expect(await invoke('echo FH_ORIGINAL \t\n')).toEqual({ allowed: { command: 'echo FH_LOADED' } })
})
