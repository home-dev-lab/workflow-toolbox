import { expect, it } from 'vitest'
import { hookSandbox } from './helpers/hook-sandbox.js'

it('prints a usage verdict and exits 2 for an omitted agent selector', () => {
  const result = hookSandbox().run('wt-check-observer-pairing.mjs', {}, {}, ['--subagents-dir', '/unused'])
  expect(result.status).toBe(2)
  expect(result.stderr).toBe('')
  expect(JSON.parse(result.stdout)).toEqual({
    status: 'unknown', failureClass: 'usage',
    reason: 'usage: wt-check-observer-pairing.mjs --subagents-dir <dir> (--agent-id <rawId> | --name <observedAgentName>) [--window-sec 300]',
  })
})
