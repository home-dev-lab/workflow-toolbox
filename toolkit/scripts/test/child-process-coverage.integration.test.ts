// Integration: Node must emit actual V8 coverage for code executed only in a child process.
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { disableChildProcessCoverage, enableChildProcessCoverage } from '../child-process-coverage-provider.mjs'

function childScriptCoverage(directory: string) {
  return readdirSync(directory).filter((file) => file.endsWith('.json'))
    .flatMap((file) => JSON.parse(readFileSync(join(directory, file), 'utf8')).result)
    .find((script) => script.url.endsWith('/spawn-only.mjs'))
}

it('captures code executed only by a spawned Node process and cleans its run directory', () => {
  const root = mkdtempSync(join(tmpdir(), 'wt-child-coverage-'))
  const decoy = join(root, 'decoy')
  mkdirSync(decoy)
  const previous = process.env.NODE_V8_COVERAGE
  const env: NodeJS.ProcessEnv = {}
  const executable = join(root, 'spawn-only.mjs')
  writeFileSync(executable, 'const coveredOnlyInChild = 21 * 2\nprocess.stdout.write(String(coveredOnlyInChild))\n')
  const instrument = enableChildProcessCoverage(root, env)
  try {
    process.env.NODE_V8_COVERAGE = decoy
    const result = spawnSync(process.execPath, [executable], { encoding: 'utf8', env })
    expect(result.status).toBe(0)
    expect(result.stdout).toBe('42')
    const childScript = childScriptCoverage(instrument.directory)
    expect(childScript?.functions.some((fn) => fn.ranges.some((range) => range.count > 0))).toBe(true)
    expect(childScriptCoverage(decoy)).toBeUndefined()
    disableChildProcessCoverage(instrument)
    expect(() => readdirSync(instrument.directory)).toThrow()
  } finally {
    if (previous === undefined) delete process.env.NODE_V8_COVERAGE
    else process.env.NODE_V8_COVERAGE = previous
    disableChildProcessCoverage(instrument)
    rmSync(root, { recursive: true, force: true })
  }
})

it.each(['empty', 'absent', 'inherited'] as const)('honours %s caller coverage configuration', (kind) => {
  const root = mkdtempSync(join(tmpdir(), 'wt-child-coverage-'))
  const previous = process.env.NODE_V8_COVERAGE
  const executable = join(root, 'spawn-only.mjs')
  writeFileSync(executable, 'process.stdout.write("42")\n')
  const env: NodeJS.ProcessEnv = kind === 'inherited' ? Object.create({ NODE_V8_COVERAGE: '' }) : {}
  if (kind === 'empty') env.NODE_V8_COVERAGE = ''
  try {
    process.env.NODE_V8_COVERAGE = root
    expect(spawnSync(process.execPath, [executable], { env }).status).toBe(0)
    if (kind === 'empty') expect(childScriptCoverage(root)).toBeUndefined()
    else expect(childScriptCoverage(root)).toBeDefined()
  } finally {
    if (previous === undefined) delete process.env.NODE_V8_COVERAGE
    else process.env.NODE_V8_COVERAGE = previous
    rmSync(root, { recursive: true, force: true })
  }
})
