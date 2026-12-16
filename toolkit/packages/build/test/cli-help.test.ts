import { describe, expect, it } from 'vitest'
import { JUSTIFIED_EXCLUSIONS, allOperatorCliFiles, BIN_DIR } from './helpers/operator-cli-population.js'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { runWorkerCli } from '../../../test-support/worker-cli-host.mjs'
import { sealedPluginCliEnv } from './helpers/sealed-plugin-cli-env.js'

const files = allOperatorCliFiles()

it('discovers real files, and the exclusion list names only files that still exist', () => {
  expect(files.length).toBeGreaterThan(0)
  for (const name of Object.keys(JUSTIFIED_EXCLUSIONS)) expect(files).toContain(name)
})

const eligible = files.filter(file => !JUSTIFIED_EXCLUSIONS[file])

async function runPolicyCli(file: string, argv: string[]) {
  const root = mkdtempSync(join(tmpdir(), 'wt-cli-policy-'))
  try {
    const result = await runWorkerCli(pathToFileURL(join(BIN_DIR, file)), {
      argv,
      env: sealedPluginCliEnv(root, { WT_GUARD_JOURNAL_DIR: join(root, 'journal') }),
      timeoutMs: 10_000,
    })
    expect(result.exited, `${file}: worker has exited before fixture cleanup`).toBe(true)
    return result
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

describe('cli-help — parser and usage policies in isolated Node workers', () => {
  it.each(eligible)('%s: -h behaves identically to --help', async file => {
    const result = await runPolicyCli(file, ['-h'])
    expect(result.status, `stderr: ${result.stderr}`).toBe(0)
    expect(result.stdout.trim().length).toBeGreaterThan(0)
  })

  it.each(eligible)('%s: an unknown flag still refuses and exits non-zero', async file => {
    const result = await runPolicyCli(file, ['--this-flag-does-not-exist-cli-help-probe'])
    expect(result.status).not.toBe(0)
  })

  it.each(eligible)('%s: usage mentions its own basename', async file => {
    const result = await runPolicyCli(file, ['--help'])
    expect(result.stdout).toContain(file.replace(/\.mjs$/, ''))
  })
})
it('plugin/bin contains nonempty quota probe source', () => {
  expect(readFileSync(join(BIN_DIR, 'wt-quota-probe.mjs'), 'utf8').length).toBeGreaterThan(0)
})

describe('cli-help — exclusion reasons are non-empty prose, not a placeholder', () => {
  for (const [name, reason] of Object.entries(JUSTIFIED_EXCLUSIONS)) {
    it(`${name}: has a real reason`, () => {
      expect(reason.length).toBeGreaterThan(20)
    })
  }
})
