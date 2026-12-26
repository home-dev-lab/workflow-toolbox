// Integration: the fixture loader must restore the actual process environment and console after dynamic import.
import { expect, it } from 'vitest'
import { readFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { runQualityFixture } from '../../../test-support/quality-changed-runner.mjs'

async function withCli(source: string, run: (root: string) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), 'wt-quality-runner-'))
  mkdirSync(join(root, 'toolkit/scripts'), { recursive: true })
  writeFileSync(join(root, 'toolkit/scripts/quality-changed.mjs'), source)
  try { await run(root) } finally { rmSync(root, { recursive: true, force: true }) }
}

it('executes the CLI in-process without a wall-clock subprocess deadline', async () => {
  const path = new URL('./quality-changed.test.ts', import.meta.url)
  expect(readFileSync(path, 'utf8')).not.toMatch(/timeout:\s*15000/)
  await withCli('export function runCli(args) { console.log(args.join(":")); console.error(process.env.FIXTURE); return 1 }', async (root) => {
    const before = process.env, log = console.log, error = console.error
    expect(await runQualityFixture(root, ['--base', 'HEAD'], { FIXTURE: 'isolated', OMIT: undefined })).toEqual({
      status: 1, stdout: '--base:HEAD', stderr: 'isolated',
    })
    expect(process.env).toBe(before)
    expect(console.log).toBe(log)
    expect(console.error).toBe(error)
  })
})
it('restores environment and console after a CLI exception', async () => {
  await withCli('export function runCli() { throw new Error("fixture failure") }', async (root) => {
    const before = process.env, log = console.log, error = console.error
    await expect(runQualityFixture(root, [], {})).rejects.toThrow('fixture failure')
    expect(process.env).toBe(before)
    expect(console.log).toBe(log)
    expect(console.error).toBe(error)
  })
})
