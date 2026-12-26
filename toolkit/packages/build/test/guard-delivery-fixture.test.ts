import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { describe, expect, it, vi } from 'vitest'
import { replayGuardDelivery } from './helpers/guard-delivery-fixture.js'
import { hookSandbox } from './helpers/hook-sandbox.js'

const guards = ['right-sized-spawn', 'plugin-release-record', 'concurrent-test', 'grounding-pre-send', 'release-push-evidence']

describe('guard delivery work bounds', () => {
  it.each(guards)('%s executes only its own two actors', (guard) => {
    const host = hookSandbox()
    const run = vi.spyOn(host, 'run')
    const rows = replayGuardDelivery('enforce', guard, host)
    expect(rows.map((row) => row.guard)).toEqual([guard, guard])
    expect(rows.map((row) => row.actor)).toEqual(['main', 'delegate'])
    expect(run.mock.calls.map(([file]) => file)).toEqual(Array(2).fill(hookFile(guard)))
  })

  it.each(['enforce', 'observe'])('%s filtered union preserves every replay field', (mode) => {
    expect(guards.flatMap((guard) => replayGuardDelivery(mode, guard))).toEqual(replayGuardDelivery(mode))
  })
})

it('bounds every assertion hook to one guard closure and two actors', () => {
  const hooks: (() => void)[] = []
  const work: (string | undefined)[] = []
  const each = (values: string[]) => (_title: string, callback: (value: string) => void) => values.forEach(callback)
  const test = Object.assign(() => {}, { each: () => () => {} })
  const describe = Object.assign((_title: string, callback: () => void) => callback(), { each })
  const source = readFileSync(new URL('./guard-deny-delivery.test.ts', import.meta.url), 'utf8')
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText
  const require = (name: string) => name === 'vitest'
    ? { describe, it: test, beforeAll: (hook: () => void) => hooks.push(hook) }
    : name === 'node:crypto' ? {} : { replayGuardDelivery: (_mode: string, guard?: string) => { work.push(guard); return [] } }
  runInNewContext(code, { require, exports: {} })
  for (const hook of hooks) {
    work.length = 0
    hook()
    expect(work).toHaveLength(1)
    expect(guards).toContain(work[0])
  }
  expect(hooks).toHaveLength(guards.length * 2)
})

function hookFile(guard: string) {
  return guard === 'grounding-pre-send' ? 'wt-grounding-pre-send-hook.mjs' : `wt-${guard}-guard-hook.mjs`
}
