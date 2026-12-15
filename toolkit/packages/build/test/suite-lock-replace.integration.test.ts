// Integration: real CLI children prove replacement execution, exit routing, and non-replaceable command classes.
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { afterAll, it } from 'vitest'
import { suiteAdmissionFixture } from './helpers/suite-lock-admission-fixture.js'
// @ts-expect-error Executable shared scenarios have no TypeScript declarations.
import { replaceScenarios } from './helpers/suite-lock-replace-scenarios.mjs'
// @ts-expect-error Executable shared scenarios have no TypeScript declarations.
import { replacementFailureScenarios } from './helpers/suite-lock-replace-failure-scenarios.mjs'

const admission = suiteAdmissionFixture(fileURLToPath(new URL('../../../../plugin', import.meta.url)))
const cli = join(admission.plugin, 'bin/wt-suite-lock.mjs')
afterAll(() => admission.close())
const help = spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8' })
if (help.status !== 0 || !help.stdout.includes('--replace <ticket-number>')) throw new Error('CLI help must document queued replacement')
const executionCases = [
  'replaces argv atomically while preserving the complete ranked record and queue order',
  'the latest of repeated queued replacements wins without starting either predecessor',
  'refuses replacement after the original command starts',
  'light static and parked CLI tickets never receive a replacement token',
]
for (const name of executionCases) {
  it(name, () => (replaceScenarios[name] as (cli: string) => Promise<void>)(cli))
}
for (const code of ['EPERM', 'ENOTSUP']) {
  const name = `starts and records the original command when closure linking fails with ${code}`
  it(name, () => (replacementFailureScenarios[name] as () => Promise<void>)())
}
it('starts the original command when closure temporary creation is denied', () =>
  (replacementFailureScenarios['starts the original command when closure temporary creation is denied'] as () => Promise<void>)())
