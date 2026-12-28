// Standalone launcher policy regression with memory files and scripted processes.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { admissionRuntime, copyAdmissionSources } from '../../../test-support/suite-lock-admission-fixtures.mjs'

const plugin = fileURLToPath(new URL('../../../../plugin/', import.meta.url))
const bin = process.env.WT_ADMISSION_BIN ?? `${plugin}/bin`
const runtime = admissionRuntime(bin)
const { fs, clock } = runtime
const root = '/fixture/isolation', config = `${root}/config`, lane = `${root}/lane`
const copied = `${root}/plugin`, launcher = `${copied}/bin/wt-lane.mjs`
const skillLauncher = fileURLToPath(new URL('./fixtures/launcher-counter/wt-lane.mjs', import.meta.url))
const env = { PATH: '/fixture/bin', HOME: `${root}/home`, CLAUDE_CONFIG_DIR: config,
  WT_LANE_HOST_STATE: `${root}/host-state`, WT_LANE_SANDBOX: 'off', WT_LANE_MIN_AVAILABLE_MIB: '0' }
const launchArgs = ['--dir', lane, '--model', 'openai/gpt-5.6-luna', '--brief', `${lane}/brief.md`, '--allow-no-git']
fs.mkdirSync(bin, { recursive: true })
fs.writeFileSync(`${bin}/wt-suite-lock-run.mjs`, readFileSync(`${bin}/wt-suite-lock-run.mjs`))
fs.chmodSync(`${bin}/wt-suite-lock-run.mjs`, 0o755)

function fixtureSource(file) {
  if (![launcher, skillLauncher].includes(file)) return undefined
  const source = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : readFileSync(file, 'utf8')
  return source.replaceAll('../../../../../../plugin/bin/', `${bin}/`)
    .replace('const root = mkdtempSync', 'export async function fixtureMain() { const root = mkdtempSync') + '\n}'
}

function host() {
  const run = admissionRuntime(bin, { fs, clock, source: fixtureSource,
    spawnSync: (command) => {
      if (command === 'pgrep') return { status: 0, stdout: Array.from({ length: 16 }, (_, i) => 1000 + i).join('\n'), stderr: '' }
      return { status: 1, stdout: '', stderr: '' }
    } })
  run.process.env = { ...env }
  run.process.argv = ['node', launcher, ...launchArgs]
  return run
}

async function run(file) {
  const context = host()
  const before = clock.stderr.length
  await context.load(file).fixtureMain()
  return { status: context.process.exitCode, stderr: clock.stderr.slice(before) }
}

async function productionControl() {
  const context = host()
  const before = clock.stderr.length
  const status = await context.load('wt-lane.mjs').main({ argv: launchArgs,
    admissionOptions: { lockPath: `${root}/production-admission.lock` } })
  return { status, stderr: clock.stderr.slice(before) }
}

for (const dir of [config, lane, `${root}/home`, `${copied}/bin`]) fs.mkdirSync(dir, { recursive: true })
copyAdmissionSources(fs, `${plugin}/.claude-plugin`, `${copied}/.claude-plugin`)
copyAdmissionSources(fs, `${bin}/lib`, `${copied}/bin/lib`)
fs.writeFileSync(`${copied}/bin/wt-suite-lock-run.mjs`, readFileSync(`${bin}/wt-suite-lock-run.mjs`))
fs.chmodSync(`${copied}/bin/wt-suite-lock-run.mjs`, 0o755)
fs.writeFileSync(`${copied}/bin/wt-lane.runtime.mjs`, readFileSync(`${bin}/wt-lane.mjs`))
fs.writeFileSync(launcher, readFileSync(skillLauncher, 'utf8').replaceAll('../../../../../../plugin/bin/', './')
  .replace("from './wt-lane.mjs'", "from './wt-lane.runtime.mjs'"))
fs.writeFileSync(`${config}/settings.json`, JSON.stringify({ env: { WT_EXECUTOR_LANE_CONSENT: 'false' } }))
fs.writeFileSync(`${lane}/brief.md`, '# fixture\n## Gates\npnpm test\n')
const real = await productionControl()
assert.equal(real.status, 1, real.stderr)
assert.match(real.stderr, /Refused: 16 lanes running, cap 16/)
console.log('production control: saturated scripted pgrep counter refuses at 16')
const adopted = await run(launcher)
assert.equal(adopted.status, 1, adopted.stderr)
assert.match(adopted.stderr, /consent is not given/, 'isolated copied launcher must reach its consent gate despite 16 ambient lanes')
fs.writeFileSync(`${config}/settings.json`, JSON.stringify({ env: { WT_EXECUTOR_LANE_CONSENT: 'true' } }))
fs.rmSync('/fixture/.local/state/wt-lane-host', { recursive: true, force: true })
env.WT_LANE_SKILLS = 'save-memory'
const skill = await run(skillLauncher)
assert.equal(skill.status, 1, skill.stderr)
assert.match(skill.stderr, /save-memory is a single-writer/, 'isolated skill launcher must reach its skill gate despite 16 ambient lanes')
console.log('2 isolated refusal paths passed with a saturated ambient counter')
