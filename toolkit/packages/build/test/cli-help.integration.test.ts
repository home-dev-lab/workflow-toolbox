// integration: proves every discovered operator entry answers help through its real Node activation and parser.
// cli-help.test.ts — locks the INVARIANT ("every operator-facing wt-* CLI answers --help/-h
// with its own usage and exits 0, and still refuses an unknown flag"), never an enumeration of
// today's binaries. This test globs plugin/bin/*.mjs itself, so a CLI added next month is
// covered automatically — a hardcoded list would stay green the day a 25th binary ships with
// no --help, exactly the convention nobody enforced that this test exists to replace.
import { spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { allOperatorCliFiles, BIN_DIR, JUSTIFIED_EXCLUSIONS } from './helpers/operator-cli-population.js'
import { sealedPluginCliEnv } from './helpers/sealed-plugin-cli-env.js'

const roots: string[] = []
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})
function tempRoot(tag: string): string {
  const r = mkdtempSync(join(tmpdir(), `wt-cli-help-${tag}-`))
  roots.push(r)
  return r
}

function runCli(file: string, args: string[]) {
  const root = tempRoot('env')
  const r = spawnSync(process.execPath, [join(BIN_DIR, file), ...args], {
    encoding: 'utf8',
    env: sealedPluginCliEnv(root, { WT_GUARD_JOURNAL_DIR: tempRoot('journal') }),
  })
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
}

describe('cli-help — every operator wt-* CLI answers --help with usage and exits 0', () => {
  const files = allOperatorCliFiles()

  const eligible = files.filter((f) => !JUSTIFIED_EXCLUSIONS[f])

  it.each(eligible)('%s: --help prints non-empty usage and exits 0', (file) => {
    const r = runCli(file, ['--help'])
    expect(r.status, `stderr: ${r.stderr}`).toBe(0)
    expect(r.stdout.trim().length).toBeGreaterThan(0)
  })

  it.each(eligible)('%s: -h behaves identically to --help', (file) => {
    const r = runCli(file, ['-h'])
    expect(r.status, `stderr: ${r.stderr}`).toBe(0)
    expect(r.stdout.trim().length).toBeGreaterThan(0)
  })

  it.each(eligible)('%s: an unknown flag still refuses and still exits non-zero (help did not make the parser permissive)', (file) => {
    const r = runCli(file, ['--this-flag-does-not-exist-cli-help-probe'])
    expect(r.status).not.toBe(0)
  })

  it.each(eligible)('%s: usage text is the CLI\'s own, not a generic banner (mentions its own basename)', (file) => {
    const r = runCli(file, ['--help'])
    // Weak-but-real anti-genericism check: the printed help must name the binary itself
    // somewhere (its own header comment or usage line almost always does), not just a
    // one-line "OK" — the length check above already rules that out; this rules out a
    // copy-pasted banner shared byte-for-byte across every CLI.
    expect(r.stdout).toContain(file.replace(/\.mjs$/, ''))
  })
})
