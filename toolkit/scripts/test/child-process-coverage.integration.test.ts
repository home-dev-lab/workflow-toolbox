// Integration: Node must emit actual V8 coverage for code executed only in a child process.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { disableChildProcessCoverage, enableChildProcessCoverage } from '../child-process-coverage-provider.mjs'

it('captures code executed only by a spawned Node process and cleans its run directory', () => {
  const root = mkdtempSync(join(tmpdir(), 'wt-child-coverage-'))
  const env: NodeJS.ProcessEnv = {}
  const executable = join(root, 'spawn-only.mjs')
  writeFileSync(executable, 'const coveredOnlyInChild = 21 * 2\nprocess.stdout.write(String(coveredOnlyInChild))\n')
  const instrument = enableChildProcessCoverage(root, env)
  try {
    const result = spawnSync(process.execPath, [executable], { encoding: 'utf8', env })
    expect(result.status).toBe(0)
    expect(result.stdout).toBe('42')
    const entries = readdirSync(instrument.directory).filter((file) => file.endsWith('.json')).map((file) => JSON.parse(readFileSync(join(instrument.directory, file), 'utf8')))
    const childScript = entries.flatMap((entry) => entry.result).find((script) => script.url.endsWith('/spawn-only.mjs'))
    expect(childScript?.functions.some((fn) => fn.ranges.some((range) => range.count > 0))).toBe(true)
    disableChildProcessCoverage(instrument)
    expect(() => readdirSync(instrument.directory)).toThrow()
  } finally {
    disableChildProcessCoverage(instrument)
    rmSync(root, { recursive: true, force: true })
  }
})
