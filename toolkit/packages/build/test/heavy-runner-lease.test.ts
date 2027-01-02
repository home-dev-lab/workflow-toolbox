import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { moduleSandbox } from './helpers/module-sandbox.js'
import { runInNewContext } from 'node:vm'

const root = join(import.meta.dirname, '../../../..')

it.each(['process-enumeration-load.mjs', 'orphan-leak-e2e.mjs', 'suite-under-load.mjs'])(
  '%s refuses before touching the host or spawning a workload', async (name) => {
    const calls: string[] = []
    const runtime = { argv: ['node', 'entry'], env: {}, stderr: { write: (text: string) => calls.push(text) }, exitCode: 0 }
    const source = readFileSync(join(root, 'toolkit/scripts', name), 'utf8')
      .replace(/^#![^\n]*\n/, '').replace(/^import .*\n/gm, '').replace(/\bexport /g, '').replaceAll('import.meta', 'meta')
    const code = `(async () => { ${source}\n })()`
    const pending = runInNewContext(code, { process: runtime, meta: {}, isInvokedDirectly: () => true,
      requireSuiteLease: async () => { throw Error('fixture lease missing') },
      resolve: () => '/fixture', spawn: () => { throw Error('workload must not spawn') } }) as Promise<void>
    if (name === 'orphan-leak-e2e.mjs') await expect(pending).rejects.toThrow('fixture lease missing')
    else { await pending; await Promise.resolve(); expect(runtime.exitCode).toBe(1) }
    expect(calls.join('')).not.toContain('workload must not spawn')
  },
)

it.each(['process-enumeration-load.mjs', 'orphan-leak-e2e.mjs', 'suite-under-load.mjs'])(
  '%s validates an inherited lease before starting its workload', (name) => {
    const source = readFileSync(join(root, 'toolkit/scripts', name), 'utf8')
    expect(source).toContain('await requireSuiteLease(')
  },
)

it('validates leases with the existing validator and preserves the explicit bypass', async () => {
  const seen: object[] = []
  const module = moduleSandbox({ '../../plugin/bin/lib/suite-lock.mjs': {
    hasSuiteLeaseAsync: async (env: object) => { seen.push(env); return false },
  } }, { process: { env: {}, argv: ['node', 'script'] } })
    .load(join(root, 'toolkit/scripts/require-suite-lease.mjs')) as {
      requireSuiteLease: (command: string, env: object) => Promise<void>
    }
  await expect(module.requireSuiteLease('exact wrapper', {})).rejects.toThrow('run: exact wrapper')
  await expect(module.requireSuiteLease('unused', { WT_SUITE_LOCK: '0' })).resolves.toBeUndefined()
  expect(seen).toEqual([{}])
})

it('accepts an inherited live lease through the shared validator', async () => {
  const module = moduleSandbox({ '../../plugin/bin/lib/suite-lock.mjs': {
    hasSuiteLeaseAsync: async (env: { WT_SUITE_LEASE?: string }) => env.WT_SUITE_LEASE === 'fixture-live',
  } }, { process: { env: {}, argv: ['node', 'script'] } })
    .load(join(root, 'toolkit/scripts/require-suite-lease.mjs')) as {
      requireSuiteLease: (command: string, env: object, argv: string[]) => Promise<void>
    }
  await expect(module.requireSuiteLease('wrapper', { WT_SUITE_LEASE: 'fixture-live' }, [])).resolves.toBeUndefined()
  await expect(module.requireSuiteLease('wrapper', {}, ["a'b", '$HOME'])).rejects.toThrow("wrapper 'a'\\''b' '$HOME'")
})
