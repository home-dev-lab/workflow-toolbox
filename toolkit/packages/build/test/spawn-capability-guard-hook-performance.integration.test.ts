// Integration: the purpose is an elapsed-time bound on the real classifier, measured in its own child process.
// spawn-capability-guard-hook-performance.integration.test.ts — a super-linear regression guard for
// plugin/bin/wt-spawn-capability-guard-hook.mjs. A quadratic window scan once took ~18 s at 8000
// repetitions of the last clause; linear classification takes tens of milliseconds, so only a
// super-linear regression, never machine load, can cross the 5000 ms bound. The classification
// result itself is locked in-process by spawn-capability-guard-hook.test.ts.

import { spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const HOOK = join(REPO_ROOT, 'plugin/bin/wt-spawn-capability-guard-hook.mjs')
const BRIEF_INTENT = join(REPO_ROOT, 'plugin/bin/lib/spawn-brief-intent.mjs')

const CLASSIFIER_CLAUSES = [
  'Write to /tmp/x.\n', 'Compare command output to /tmp/x.\n',
  'Write to /tmp/x ', 'Compare command output to /tmp/x ',
]

// Evaluate the real classifier in a child, excluding input/resolution/journal work from timing.
const CLASSIFIER_SCRIPT = `
  const fs = require('node:fs')
  const vm = require('node:vm')
  const source = fs.readFileSync(process.argv[1], 'utf8')
    .replace(/^#!.*\\n/, '')
    .replace(/^import .*$/gm, '')
    .replace("runFailOpenHook('wt-spawn-capability-guard-hook.mjs', main)", '')
  const lib = fs.readFileSync(process.argv[2], 'utf8').replace(/^export /gm, '')
  const prompt = JSON.parse(fs.readFileSync(0, 'utf8'))
  const result = vm.runInNewContext(lib + '\\n' + source + \`\n
    const start = performance.now()
    const intent = findWriteIntent(prompt)
    const routed = finalMessageRoutes(prompt).length > 0;
    ({ elapsed: performance.now() - start, pattern: intent.pattern, suppression: intent.suppression, routed })
  \`, { prompt, performance })
  console.log(JSON.stringify(result))
`



describe('wt-spawn-capability-guard-hook', () => {
  describe('classification scales with repeated clauses', () => {
    // Separated clauses exercise boundary lookup; one unbroken clause exercises the context windows
    // around each candidate (a quadratic window scan took ~18 s at 8000 repetitions of the last row).
    // The bound is generous on purpose: linear classification takes tens of milliseconds, so only a
    // super-linear regression, never machine load, can cross it.
    it.each(CLASSIFIER_CLAUSES)(
      'classifies 20000 repetitions under 5000 ms: %s', (clause) => {
        // Evaluate the real classifier in a child, excluding input/resolution/journal work from timing.
        const script = CLASSIFIER_SCRIPT
        const res = spawnSync(process.execPath, ['-e', script, HOOK, BRIEF_INTENT], {
          input: JSON.stringify(clause.repeat(20000)), encoding: 'utf8', timeout: 90000,
        })
        expect(res.status, res.stderr).toBe(0)
        const result = JSON.parse(res.stdout)
        process.stdout.write(`classifier ${JSON.stringify(clause)}: ${result.elapsed.toFixed(1)} ms\n`)
        expect(result.pattern).toBe(clause.startsWith('Write') ? 'write-to-path' : 'save-to-path')
        expect(result.suppression).toBe(clause.startsWith('Write') ? undefined : 'noun')
        expect(result.routed).toBe(false)
        expect(result.elapsed).toBeLessThan(5000)
      }, 100000,
    )
  })
})
