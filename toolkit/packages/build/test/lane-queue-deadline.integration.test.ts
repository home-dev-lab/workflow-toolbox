// Integration: each case runs the real lane deadline worker selftests under a real `node --test` child; the real worker process is the purpose.
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { it } from 'vitest'
import { requirePasses } from './helpers/node-test-result.js'

it.each(['idle', 'preemptive', 'budget', 'replay', 'publish', 'total', 'authority', 'late', 'claim', 'pause', 'aggregate', 'renewal', 'evidence', 'transport', 'termination', 'verdict'])('locks %s lane deadlines through the real worker', (family) => {
  const selected = family === 'termination' ? './lane-termination-deadline.selftest.mjs' : ['authority', 'late', 'claim', 'pause', 'aggregate', 'renewal', 'evidence', 'transport', 'verdict'].includes(family) ? './lane-broker-deadline.selftest.mjs' : './lane-queue-deadline.selftest.mjs'
  const scripts = (family === 'total' ? [selected, './lane-broker-deadline.selftest.mjs'] : [selected]).map((name) => fileURLToPath(new URL(name, import.meta.url)))
  const result = spawnSync(process.execPath, ['--test', `--test-name-pattern=^${family}:`, ...scripts], { encoding: 'utf8', timeout: 15_000 })
  requirePasses(result)
})

// Unix-socket integration is separate so portable families never accept skips.
it.skipIf(process.platform === 'win32')('locks native broker socket integration with positive passes and zero skips', () => {
  const script = fileURLToPath(new URL('./lane-broker-deadline.selftest.mjs', import.meta.url))
  requirePasses(spawnSync(process.execPath, ['--test', '--test-name-pattern=^native-', script], { encoding: 'utf8', timeout: 15_000 }))
})
