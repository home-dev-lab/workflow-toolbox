import { expect, it } from 'vitest'
import { fileURLToPath } from 'node:url'
import { runAsyncScript, scriptContext } from '../../../test-support/async-script.js'

it('runs the watcher entry and exits without arming a relay session', async () => {
  const script = fileURLToPath(new URL('../../../../plugin/bin/wt-arc-watch.mjs', import.meta.url))
  let stdout = ''
  const context = scriptContext({ WT_SESSION_ROLE: 'relay' }, [script], text => { stdout += text }, () => {
    throw new Error('relay must not schedule a poll')
  })
  let stderr = ''
  context.process.stderr.write = (text: string) => { stderr += text }
  await runAsyncScript(script, context)
  expect(stderr).toBe('')
  expect(stdout).toBe('ARC WATCH NOT ARMED: relay session (WT_SESSION_ROLE=relay) — this session only relays; it cannot act on this watcher\'s events\n')
})
