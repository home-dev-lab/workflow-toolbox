// Integration: real child processes prove termination and relocated generated-launcher behavior.
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

// A real OS child is necessary to prove termination, rather than only option forwarding.
it('kills a stalled synchronous hook child at the OS boundary', () => {
  const script = fileURLToPath(new URL('./bounded-hook-spawn.integration.test.mjs', import.meta.url))
  const result = spawnSync(process.execPath, ['--test', '--test-reporter=tap', '--test-name-pattern=^an explicit shorter deadline', script], {
    encoding: 'utf8', timeout: 120_000, killSignal: 'SIGKILL',
  })
  expect(result.error, result.stderr).toBeUndefined()
  expect(result.status, result.stdout + result.stderr).toBe(0)
  expect(result.stdout).toContain('# pass 1')
}, 150_000)

it('checks relocated cleanup success and unmodified generated launcher exits', () => {
  const script = fileURLToPath(new URL('./bounded-hook-spawn.integration.test.mjs', import.meta.url))
  const result = spawnSync(process.execPath, ['--test', '--test-reporter=tap', '--test-name-pattern=^(all generated|relocated launcher)', script], {
    encoding: 'utf8', timeout: 120_000, killSignal: 'SIGKILL',
  })
  expect(result.error, result.stderr).toBeUndefined()
  expect(result.status, result.stdout + result.stderr).toBe(0)
  expect(result.stdout).toContain('# pass 4')
}, 150_000)
