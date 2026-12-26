// The `node --test` exit reporter's own logic, driven with the runner's event objects in process. That a real runner
// delivers these fields is checked in shipped-rules-on-demand.integration.test.ts.
import { describe, expect, it } from 'vitest'
// @ts-expect-error Plain ESM test helper has no TypeScript declarations.
import nodeTestExitReporter, { describeFileFailure } from './helpers/node-test-exit-reporter.mjs'

async function* events(list: unknown[]) {
  for (const event of list) yield event
}

async function report(list: unknown[]): Promise<string[]> {
  const lines: string[] = []
  for await (const line of nodeTestExitReporter(events(list))) lines.push(line as string)
  return lines
}

const fileFailure = (error: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  ({ type: 'test:fail', data: { file: '/work/quiet-exit.test.mjs', name: 'quiet-exit.test.mjs', details: { error }, ...extra } })

describe('node --test exit reporter', () => {
  it('names the exit code in decimal and hex, the signal and the failure type of a failed file', async () => {
    expect(await report([fileFailure({ exitCode: 3, signal: null, failureType: 'testCodeFailure' })])).toEqual([
      'node --test: /work/quiet-exit.test.mjs exited with code 3 (0x3), signal none, failure type testCodeFailure\n',
    ])
  })

  it('prints an unsigned hex code for a negative status and names a kill signal', async () => {
    expect(await report([fileFailure({ exitCode: -1073741819, signal: 'SIGKILL', failureType: 'testCodeFailure' })])).toEqual([
      'node --test: /work/quiet-exit.test.mjs exited with code -1073741819 (0xC0000005), signal SIGKILL, failure type testCodeFailure\n',
    ])
  })

  it('omits the hex part for a missing code, falls back to the test name and to an unknown failure type', async () => {
    expect(await report([fileFailure({ signal: 'SIGTERM' }, { file: undefined })])).toEqual([
      'node --test: quiet-exit.test.mjs exited with code undefined, signal SIGTERM, failure type unknown\n',
    ])
  })

  it('stays silent for passes, diagnostics and failures that carry no process outcome', async () => {
    expect(await report([
      { type: 'test:pass', data: { file: '/work/a.test.mjs', details: { error: { exitCode: 1 } } } },
      { type: 'test:diagnostic', data: { message: 'tests 1' } },
      fileFailure({ message: 'assertion failed' }),
      { type: 'test:fail', data: { file: '/work/b.test.mjs', details: {} } },
      { type: 'test:fail', data: { file: '/work/c.test.mjs', details: { error: 'text' } } },
      { type: 'test:fail' },
    ])).toEqual([])
  })

  it('describes a failure from the signal alone', () => {
    expect(describeFileFailure({ name: 'n', details: { error: { signal: 'SIGINT' } } }))
      .toBe('node --test: n exited with code undefined, signal SIGINT, failure type unknown\n')
  })
})
