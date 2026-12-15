// Integration: real kernel symlink canonicalization must give Git the same private checkout spelling on add/remove.
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, vi } from 'vitest'
import { moduleSandbox } from './helpers/module-sandbox.js'

it('canonicalizes an aliased temporary directory before registering and removing its own certification checkout', () => {
  const temp = fs.mkdtempSync(join(tmpdir(), 'wt-quality-alias-'))
  try { checkAliasedCheckout(temp) } finally { fs.rmSync(temp, { recursive: true, force: true }) }
})

function checkAliasedCheckout(temp: string) {
  const actual = join(temp, 'actual'); fs.mkdirSync(actual)
  const alias = join(temp, 'alias'); fs.symlinkSync(actual, alias, 'junction')
  const root = join(temp, 'repository'); fs.mkdirSync(root)
  const manifest = JSON.stringify({ scripts: { quality: 'node quality.mjs' } })
  fs.writeFileSync(join(root, 'package.json'), manifest)
  const execute = vi.fn((...args: [string, string[], object]) => { expect(args).toHaveLength(3); return '' })
  const loaded = moduleSandbox({
    'node:fs': fs, 'node:os': { tmpdir: () => alias }, 'node:child_process': { execFileSync: execute },
    'node:crypto': { randomUUID: () => 'fixture-nonce' },
    '../suite-lock.mjs': { spawnNeedsShell: () => false },
    '../resolved-binary.mjs': { resolvedBinary: () => '/fixture/bin/git' },
  }, { process: { env: {}, platform: 'linux' } })
    .load(fileURLToPath(new URL('../../../../plugin/bin/lib/host/integration-quality.mjs', import.meta.url)))
  const prepare = loaded.prepareCertification as (root: string, runner: (...args: never[]) => unknown, base: string) => { checkout: string }
  const cleanup = loaded.cleanupCertification as (options: object) => void
  const additions: string[] = []
  const runner = (program: string, args: string[], options: object) => {
    const checkout = args.at(-2)!
    expect(program).toBe('git')
    expect(args).toEqual(['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-C', root, 'worktree', 'add', '--detach', checkout, 'HEAD'])
    expect(options).toEqual({ encoding: 'utf8', timeout: 120000, maxBuffer: 268435456, env: { GIT_NO_LAZY_FETCH: '1' } })
    fs.mkdirSync(checkout)
    additions.push(checkout)
    fs.writeFileSync(join(checkout, 'package.json'), manifest)
    return { status: 0, stdout: '' }
  }
  const certification = prepare(root, runner, 'HEAD')
  const canonicalCheckout = (fs.realpathSync.native ?? fs.realpathSync)(certification.checkout)
  cleanup({ certification })
  expect(additions, 'Git registration must receive the canonical checkout spelling').toEqual([canonicalCheckout])
  expect(execute.mock.calls[0]?.[1]?.at(-1), 'Git removal must use the same canonical checkout').toBe(canonicalCheckout)
}
