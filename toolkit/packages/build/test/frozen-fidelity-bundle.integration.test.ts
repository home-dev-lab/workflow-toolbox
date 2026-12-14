// integration: real Git and protected filesystem reads must agree with the fidelity unit adapters.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
// @ts-expect-error plugin runtime helper
import { freezeFidelityBundle, verifyFidelityBundle } from '../../../../plugin/bin/lib/frozen-fidelity-bundle.mjs'

it('freezes and verifies a real commit, then refuses changed bytes and a new HEAD', () => {
  const root = mkdtempSync(join(tmpdir(), 'fidelity-contract-'))
  const repo = join(root, 'repo'), bundle = join(root, 'bundle')
  mkdirSync(repo)
  const env = { ...process.env, GIT_CONFIG_GLOBAL: join(root, 'config'), GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_COUNT: '0', GIT_CONFIG_PARAMETERS: undefined, GIT_DIR: undefined, GIT_WORK_TREE: undefined,
    GIT_INDEX_FILE: undefined, GIT_COMMON_DIR: undefined, GIT_OBJECT_DIRECTORY: undefined,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined }
  writeFileSync(env.GIT_CONFIG_GLOBAL, '')
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo, env, encoding: 'utf8' }).trim()
  try {
    git('init', '-q'); writeFileSync(join(repo, 'source.txt'), 'before\n')
    git('add', '.'); git('commit', '-qm', 'base')
    const head = git('rev-parse', 'HEAD')
    mkdirSync(join(repo, '.lane')); writeFileSync(join(repo, '.lane', 'quality.log'), 'quality\nEXIT=0\n')
    const frozen = freezeFidelityBundle({ root: repo, outDir: bundle, card: 'fixture', session: 'contract', base: head, head, files: ['.lane/quality.log'] })
    expect(frozen.files[0]).toMatchObject({ name: '.lane/quality.log', kind: 'gate', exit: '0', bytes: 15 })
    expect(verifyFidelityBundle({ root: repo, dir: bundle, requireHead: true, requireCleanTree: true })).toEqual(frozen)
    writeFileSync(join(repo, 'source.txt'), 'after\n')
    expect(() => verifyFidelityBundle({ root: repo, dir: bundle, requireCleanTree: true })).toThrow('tree identity no longer matches root')
    git('add', 'source.txt'); git('commit', '-qm', 'changed')
    expect(() => verifyFidelityBundle({ root: repo, dir: bundle, requireHead: true })).toThrow('head identity no longer matches root')
  } finally { rmSync(root, { recursive: true, force: true }) }
})
