// integration: native Git output and the real CLI entry must produce repository-backed facts.
import { spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, it } from 'vitest'
// @ts-expect-error runtime fixture module
import { buildTrapSet } from './fixtures/wave-facts/build-trap-set.mjs'
import { sealedPluginCliEnv } from './helpers/sealed-plugin-cli-env.js'
// @ts-expect-error public runtime module
import { gatherFacts, writeFacts } from '../../../../plugin/bin/lib/wave-facts.mjs'

// Windows measured 18.8 s before later runs exceeded the 20 s default timeout.
it('collects the fixture population through native Git and the public CLI', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wave-facts-contract-'))
  try {
    const fixture = buildTrapSet(join(root, 'traps'))
    const out = join(root, 'facts')
    const result = spawnSync(process.execPath, [resolve(import.meta.dirname, '../../../../plugin/bin/wt-wave-facts.mjs'),
      '--cards-file', fixture.exportFile, '--out', out, '--now', '2026-11-19T15:00:00.000Z',
      ...fixture.repos.flatMap((repo: { name: string; path: string }) => ['--repo', `${repo.name}=${repo.path}`])], {
      encoding: 'utf8', env: sealedPluginCliEnv(root),
    })
    expect(result.status, result.stderr).toBe(0)
    const facts = JSON.parse(readFileSync(join(out, 'facts.json'), 'utf8'))
    expect(facts.cards).toHaveLength(14)
    expect(facts.cards[13].checks['path-refs']).toMatchObject({ status: 'done', result: 'pass' })
    expect(facts.cards[0].checks['symbol-refs'].evidence.join('\n')).toMatch(/retryBudget app: [1-9]\d* hits/)
    expect(readFileSync(join(out, 'tree/app/src/queue.mjs'), 'utf8')).toBe('export const retryBudget = 3\nexport const queue = []\n')
    const direct = await gatherFacts({ cardsFile: fixture.exportFile, repos: fixture.repos, out, now: '2026-11-19T15:00:00.000Z' })
    expect(direct).toEqual(facts)
    await writeFacts(direct, out)
    expect(JSON.parse(readFileSync(join(out, 'facts.json'), 'utf8'))).toEqual(facts)
  } finally { rmSync(root, { recursive: true, force: true }) }
}, 60_000)
