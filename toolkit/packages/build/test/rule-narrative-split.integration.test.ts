// Integration: proves the executable search-path seal contains a mutant that bypasses the injected runner and binary override.
import { afterAll, describe, expect, it } from 'vitest'
import { spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { sealRuleNarrativeFile } from '../../../test-support/rule-narrative-stub.js'
import { sealedPluginCliEnv } from './helpers/sealed-plugin-cli-env.js'
import { addedLines, detectNarrative } from '../../../../plugin/bin/lib/rule-narrative-detect.mjs'

const lines = addedLines({ tool: 'Write', input: { content: 'Keep retries.\nAlice said at 16h50 to retry.\nCheck the ACK.' } })
const findings = detectNarrative(lines)
const fileSeal = sealRuleNarrativeFile()
afterAll(fileSeal.restore)

describe('rule narrative executable seal', () => {
  it.skipIf(process.platform === 'win32')('seals a mutation ignoring the injected runner and binary override at file level', async () => {
    const dir = join(fileSeal.root, 'mutated-lib')
    cpSync(new URL('../../../../plugin/bin/lib/', import.meta.url), dir, { recursive: true })
    const file = join(dir, 'rule-narrative-split.mjs')
    const original = readFileSync(file, 'utf8')
    expect(original).toContain('await run({ ...request, timeoutMs, signal, env })')
    writeFileSync(file, original.replace('await run({ ...request, timeoutMs, signal, env })',
      'await runSplitChild({ ...request, timeoutMs, signal, env })')
      .replace("env.WT_RULE_NARRATIVE_CLAUDE_BIN || 'claude'", "'claude'"))
    const script = `import { splitNarrative } from ${JSON.stringify(pathToFileURL(file).href)};
      const result = await splitNarrative({ lines: ${JSON.stringify(lines)}, findings: ${JSON.stringify(findings)},
        run: () => { throw new Error('mutant must ignore the injected runner') } });
      console.log(JSON.stringify(result));`
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      env: sealedPluginCliEnv(fileSeal.root), encoding: 'utf8', timeout: 15000,
    })
    expect(run.status).toBe(0)
    expect(JSON.parse(run.stdout).ok).toBe(true)
    expect(existsSync(fileSeal.env.TEST_RULE_STUB_RECORD!)).toBe(true)
    expect(JSON.parse(readFileSync(fileSeal.env.TEST_RULE_STUB_RECORD!, 'utf8')).stdin).toContain('Alice said at 16h50')
  }, 20000)
})
