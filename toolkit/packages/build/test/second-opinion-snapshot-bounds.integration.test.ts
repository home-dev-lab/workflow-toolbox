// integration: native Git tracked-file output and filesystem snapshot permissions are the contract.
import { spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { sealedPluginCliEnv } from './helpers/sealed-plugin-cli-env.js'
// @ts-expect-error runtime snapshot adapter
import { withSecondOpinionSnapshot } from '../../../../plugin/bin/lib/host/second-opinion-snapshot.mjs'

it('copies tracked working-tree bytes while excluding untracked files and Git metadata', async () => {
  const root = mkdtempSync(join(tmpdir(), 'snapshot-contract-'))
  try {
    const repo = join(root, 'repo'); mkdirSync(repo)
    const request = join(root, 'request.md'); writeFileSync(request, 'Review ./source.txt')
    const env = sealedPluginCliEnv(root, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' })
    expect(spawnSync('git', ['init', '-q'], { cwd: repo, env }).status).toBe(0)
    writeFileSync(join(repo, 'source.txt'), 'base')
    expect(spawnSync('git', ['add', '--', 'source.txt'], { cwd: repo, env }).status).toBe(0)
    writeFileSync(join(repo, 'source.txt'), 'working-tree edit')
    writeFileSync(join(repo, 'untracked.txt'), 'outside selection')
    let copied = ''
    await withSecondOpinionSnapshot({ repo, repoSpelling: repo, request, route: 'opus' }, ({ repo: snapshot }: { repo: string }) => {
      copied = snapshot
      expect(readFileSync(join(snapshot, 'source.txt'), 'utf8')).toBe('working-tree edit')
      expect(existsSync(join(snapshot, 'untracked.txt'))).toBe(false)
      expect(existsSync(join(snapshot, '.git'))).toBe(false)
    })
    expect(existsSync(copied)).toBe(false)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
