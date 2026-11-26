// Seconds-long standalone regression: no Vitest suite lease or real lane load.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { writeIsolatedLaneLauncher } from './helpers/isolated-lane-launcher.mjs'

const plugin = fileURLToPath(new URL('../../../../plugin/', import.meta.url))
const root = mkdtempSync(join(tmpdir(), 'lane-test-isolation-'))
const bin = join(root, 'bin'); const config = join(root, 'config'); const lane = join(root, 'lane')
const copied = join(root, 'plugin'); const launcher = join(copied, 'bin', 'wt-lane.mjs')
const skillLauncher = fileURLToPath(new URL('./fixtures/launcher-counter/wt-lane.mjs', import.meta.url))
const env = { PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`, HOME: join(root, 'home'), CLAUDE_CONFIG_DIR: config, WT_LANE_HOST_STATE: join(root, 'host-state'), WT_LANE_SANDBOX: 'off', WT_LANE_MIN_AVAILABLE_MIB: '0' }
const launchArgs = ['--dir', lane, '--model', 'openai/gpt-5.6-luna', '--brief', join(lane, 'brief.md'), '--allow-no-git']

function run(file) {
  return spawnSync(process.execPath, [file, ...launchArgs], { env, encoding: 'utf8', timeout: 10_000 })
}

function productionControl() {
  const module = new URL('../../../../plugin/bin/wt-lane.mjs', import.meta.url).href
  const source = `import { main } from ${JSON.stringify(module)}; process.exitCode = await main({ argv: ${JSON.stringify(launchArgs)}, admissionOptions: { lockPath: ${JSON.stringify(join(root, 'production-admission.lock'))} } })`
  return spawnSync(process.execPath, ['--input-type=module', '--eval', source], { env, encoding: 'utf8', timeout: 10_000 })
}

try {
  if (process.platform === 'win32') {
    console.log('SKIP: saturation control requires POSIX pgrep; Windows admission is explicitly NOT MEASURED')
  } else {
    for (const dir of [bin, config, lane, join(copied, 'bin')]) mkdirSync(dir, { recursive: true })
    cpSync(join(plugin, '.claude-plugin'), join(copied, '.claude-plugin'), { recursive: true })
    cpSync(join(plugin, 'bin', 'lib'), join(copied, 'bin', 'lib'), { recursive: true })
    cpSync(join(plugin, 'bin', 'wt-suite-lock-run.mjs'), join(copied, 'bin', 'wt-suite-lock-run.mjs'))
    writeIsolatedLaneLauncher(launcher, readFileSync(join(plugin, 'bin', 'wt-lane.mjs'), 'utf8'))
    writeFileSync(join(config, 'settings.json'), JSON.stringify({ env: { WT_EXECUTOR_LANE_CONSENT: 'false' } }))
    writeFileSync(join(lane, 'brief.md'), '# fixture\n## Gates\npnpm test\n')
    writeFileSync(join(bin, 'pgrep'), `#!/bin/sh\nprintf '%s\\n' ${Array.from({ length: 16 }, (_, i) => 2147483000 + i).join(' ')}\n`)
    chmodSync(join(bin, 'pgrep'), 0o755)
    const real = productionControl()
    assert.equal(real.status, 1, real.stderr)
    assert.match(real.stderr, /Refused: 16 lanes live, cap 16/)
    console.log('production control: saturated real pgrep counter refuses at 16')
    const adopted = run(launcher)
    assert.equal(adopted.status, 1, adopted.stderr)
    assert.match(adopted.stderr, /consent is not given/, 'isolated copied launcher must reach its consent gate despite 16 ambient lanes')
    writeFileSync(join(config, 'settings.json'), JSON.stringify({ env: { WT_EXECUTOR_LANE_CONSENT: 'true' } }))
    env.WT_LANE_SKILLS = 'save-memory'
    const skill = run(skillLauncher)
    assert.equal(skill.status, 1, skill.stderr)
    assert.match(skill.stderr, /save-memory is a single-writer/, 'isolated skill launcher must reach its skill gate despite 16 ambient lanes')
    console.log('2 isolated refusal paths passed with a saturated ambient counter')
  }
} finally { rmSync(root, { recursive: true, force: true }) }
