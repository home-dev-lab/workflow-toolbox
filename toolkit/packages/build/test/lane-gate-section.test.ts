import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { lanePrivateHost } from './helpers/lane-private-host.mjs'
import { runnerHost, windowsHost, type HostModel } from './helpers/host-model.mjs'

const launcher = fileURLToPath(new URL('../../../../plugin/bin/wt-lane.mjs', import.meta.url))
const moduleRoot = mkdtempSync(join(tmpdir(), 'lane-gate-module-'))
const moduleHost = lanePrivateHost(moduleRoot)
const gateModule = moduleHost.load('wt-lane.mjs')
const { BRIEF_GATE_RUNNABLES, briefEvidenceLines } = gateModule
const parse = (argv: string[]) => activeHost.load('wt-lane.mjs').parse!(argv)
let activeHost = moduleHost
const laneHostDir = (dir: string, options?: unknown) => {
  void options
  return activeHost.load('lib/host/lane-host-dir.mjs').laneHostDir!(dir) as string
}
const { briefGateSectionRefusal } = gateModule
const { laneWorkerEnv } = gateModule
const sealedPluginCliEnv = (root: string, overrides: Record<string, string>): Record<string, string> => ({ HOME: root, ...overrides })
const process = { execPath: '/node' }
async function runLauncher(binary: string, argv: string[], options: { encoding: string, env?: Record<string, string> }) {
  expect(binary).toBe('/node')
  expect(argv[0]).toBe(launcher)
  expect(options.encoding).toBe('utf8')
  const host = activeHost
  expect(host.process.env).toMatchObject({ HOME: host.process.cwd() })
  expect(host.process.env.WT_LANE_HOST_STATE).toBe(join(host.process.cwd(), 'state'))
  host.output.stdout = ''; host.output.stderr = ''
  Object.assign(host.process.env, options.env)
  const status = await host.load('wt-lane.mjs').main!({ argv: argv.slice(1) })
  return { status, ...host.output, error: undefined }
}
const roots: { root: string, dir: string }[] = []
function legacyGateExample(command: string) {
  if (command.startsWith('.')) return `node gate${command}`
  if (command === 'node --test') return 'node --test gate.test.mjs'
  return command
}
// A path production hands back must lie inside the case's private root; rebuild it from that root.
function inside(root: string, file: string) {
  const rest = relative(root, file)
  expect(rest.startsWith('..'), `${file} escapes ${root}`).toBe(false)
  return join(root, rest)
}
afterEach(() => {
  for (const entry of roots.splice(0)) {
    rmSync(inside(entry.root, laneHostDir(entry.dir)), { recursive: true, force: true })
    rmSync(entry.root, { recursive: true, force: true })
  }
})

describe('brief gate section: missing and runnable', () => {
  it.each([
    '# Brief\npnpm test',
    '## Gates\nRemember to check things.',
    '## Gates pnpm test\nNo runnable line below the heading.',
    '### Gates\npnpm test',
    '## Running gates: never in the foreground\ngate-chain.sh typecheck lint quality test',
    '## Gates\nNo command here.\n## Implementation\npnpm test',
    '## Gates\n## Other\n### Gates\npnpm test',
  ])('refuses missing or empty level-two sections: %s', (text) => {
    expect(briefGateSectionRefusal(text)).toMatch(/has no gate section|no runnable gate/)
  })

  it.each(BRIEF_GATE_RUNNABLES as readonly string[])('accepts the declared runnable %s', (command: string) => {
    const runnable = legacyGateExample(command)
    expect(briefGateSectionRefusal(`## Gates\nRun: ${runnable}\n`)).toBeNull()
  })

  it.each(
    (BRIEF_GATE_RUNNABLES as readonly string[]).filter((command) => /^pnpm [a-z]/.test(command) && !command.startsWith('pnpm exec ')),
  )('accepts the pnpm run form of %s', (command: string) => {
    const runForm = command.replace(/^pnpm /, 'pnpm run ')
    expect(briefGateSectionRefusal(`## Gates\nRun: ${runForm}\n`)).toBeNull()
    expect(briefGateSectionRefusal(`## Gates\n- \`${runForm.replace(' run ', '  run\t')}\`\n`)).toBeNull()
  })

  it.each([
    'pnpm run quality:static',
    'pnpm run typecheck',
    'pnpm exec vitest run tests/mcp-capture',
    'pnpm\texec  vitest\trun tests/mcp-capture',
  ])('accepts the context-mode rule gate line %j on its own', (line) => {
    expect(briefGateSectionRefusal(`## Gates\n- \`${line}\`\n`)).toBeNull()
  })
})

describe('brief gate section: pnpm forms and spelling', () => {
  it('accepts the reported brief whose Gates list only pnpm run and pnpm exec vitest forms', () => {
    const brief = '# Brief\n\n## Gates\nRun by exit code each:\n- `pnpm run quality:static`\n- `pnpm run typecheck`\n- `pnpm exec vitest run tests/mcp-capture`\n'
    expect(briefGateSectionRefusal(brief, { brief: 'brief.md' })).toBeNull()
  })

  it.each([
    '## Gates\npnpm run build',
    '## Gates\npnpm run',
    '## Gates\npnpm exec tsc --noEmit',
    '## Gates\npnpm runtypecheck',
    '## Notes\npnpm run typecheck\n## Gates\nNothing runnable.',
    '## Notes\npnpm exec vitest run x\n## Gates\nNothing runnable.',
    '## Gates\npnpm run exec vitest run tests/mcp-capture',
    '## Gates\npnpm exec vitest --help',
    '## Gates\npnpm exec vitest --version',
    '## Gates\npnpm exec vitest-not-a-runner',
  ])('still refuses a Gates section with no recognised runnable: %j', (text) => {
    expect(briefGateSectionRefusal(text)).toMatch(/has no gate section|no runnable gate/)
  })

  it.each(['## gAtEs — queue', '##\tGates', '## Gates — keep the lock queue short'])('accepts heading spelling %s', (heading) => {
    expect(briefGateSectionRefusal(`${heading}\r\n### Checks\r\npnpm test\r\n`)).toBeNull()
  })

  it('accepts a later valid Gates section after an empty one', () => {
    expect(briefGateSectionRefusal('## Gates\nEmpty.\n## Notes\nText.\n## Gates\npnpm test')).toBeNull()
  })

  it('accepts Gates after another section', () => {
    expect(briefGateSectionRefusal('## Implementation\nWrite code.\n## Gates\npnpm test')).toBeNull()
  })
})

describe('brief gate section: exemptions and refusal text', () => {
  it.each([{ owner: 'pilot' }, { role: 'critic' }, { role: 'review' }, { role: 'refutation' }, { noGateSectionReason: 'research only' }])('exempts %j', (options) => {
    expect(briefGateSectionRefusal('# Read only', options)).toBeNull()
  })

  it.each([{ owner: 'session' }, { role: 'code' }, { role: 'pilot' }, { noGateSectionReason: '' }, { noGateSectionReason: ' \t' }])('does not exempt %j', (options) => {
    expect(briefGateSectionRefusal('# Work', options)).toContain('has no gate section')
  })

  it('provides a pasteable command and the shared runnable list without echoing content', () => {
    const refusal = briefGateSectionRefusal('private brief body', { brief: 'brief.md' })
    expect(refusal).toMatch(/^wt-lane: Refused: brief brief.md has no gate section/)
    expect(refusal).toContain('## Gates\nAccepted shapes:')
    for (const command of BRIEF_GATE_RUNNABLES) expect(refusal).toContain(command)
    expect(refusal).toContain('each pnpm script also as pnpm run <script>')
    expect(refusal).toContain('--owner pilot; --role critic|review|refutation; --no-gate-section <reason>')
    expect(refusal).not.toContain('private brief body')
  })
})

function fixture(model: HostModel = runnerHost()) {
  // Created under the canonical temporary directory, so the returned path is already canonical.
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'lane-gate-section-'))
  const dir = join(root, 'worktree')
  mkdirSync(dir)
  activeHost = lanePrivateHost(root, {}, model)
  activeHost.cache.set(new URL('../../../../plugin/bin/lib/host/lane-launch-admission.mjs', import.meta.url).href,
    { withLaneLaunchAdmission: async (launch: (lease: unknown) => unknown) => launch({ trackWorker() {} }) })
  roots.push({ root, dir })
  const brief = join(dir, 'brief.md')
  writeFileSync(brief, '# Work\nWrite the feature.\n')
  return { root, dir, brief, args: ['--dir', dir, '--brief', brief, '--model', 'openai/example', '--allow-no-git'] }
}

describe('lane pnpm dependency verification', () => {
  it('defaults the environment handed to the worker without mutating the caller', () => {
    const env = { PATH: 'tools', npm_config_verify_deps_before_run: 'false' }
    expect(laneWorkerEnv(env, null).pnpm_config_verify_deps_before_run).toBe('false')
    expect(env).not.toHaveProperty('pnpm_config_verify_deps_before_run')
    expect(laneWorkerEnv({ PATH: 'tools' }, null)).toEqual({ PATH: 'tools', pnpm_config_verify_deps_before_run: 'false', WT_SUITE_LOCK_CONTEXT: 'lane', WT_SUITE_LOCK_PRIORITY: 'P2' })
  })

  it.each(['true', 'false', ''])('preserves explicit caller value %j in the worker environment', (value) => {
    const env = { pnpm_config_verify_deps_before_run: value }
    expect(laneWorkerEnv(env, 'P0')).toMatchObject({ ...env, WT_SUITE_LOCK_PRIORITY: 'P0' })
  })

  it.each([['pnpm_config_verify_deps_before_run'], ['PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN']])('adds no default beside a caller %s', (name) => {
    for (const value of ['true', '']) expect(laneWorkerEnv({ PATH: 'tools', [name]: value }, null)).toEqual({ PATH: 'tools', [name]: value, WT_SUITE_LOCK_CONTEXT: 'lane', WT_SUITE_LOCK_PRIORITY: 'P2' })
  })

  it.each([
    ['export npm_config_verify_deps_before_run=false', true],
    ['export NPM_CONFIG_VERIFY_DEPS_BEFORE_RUN=false', true],
    ['export npm_config_verify_deps_before_run=false\nexport PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN=false', false],
    ['`npm_config_verify_deps_before_run` is disabled.', true],
    ['export pnpm_config_verify_deps_before_run=false', false],
    ['npm_config_verify_deps_before_run=false\npnpm_config_verify_deps_before_run=true', false],
    ['No dependency configuration.', false],
    ['other_npm_config_verify_deps_before_run=false', false],
  ])('warns only for an npm-only brief at launch: %s', async (text, warn) => {
    const f = fixture()
    writeFileSync(f.brief, `# Work\n${text}\n## Gates\npnpm typecheck\n`)
    const env = sealedPluginCliEnv(f.root, { WT_LANE_MIN_AVAILABLE_MIB: '0', WT_LANE_FIXTURE_HOME: join(f.root, 'home') })
    const result = await runLauncher(process.execPath, [launcher, ...f.args], { encoding: 'utf8', env })
    expect(result.error).toBeUndefined()
    expect(result.status, 'warn-only: still reaches the sealed-environment stop').toBe(1)
    const warning = result.stderr.split('\n').find((line) => line.startsWith('wt-lane: Warning:'))
    if (warn) {
      expect(warning).toContain('use pnpm_config_verify_deps_before_run=false')
      expect(warning).toContain('npm_config_verify_deps_before_run')
    } else expect(warning).toBeUndefined()
    expect(readFileSync(join(inside(f.root, laneHostDir(f.dir, { env, home: env.WT_LANE_FIXTURE_HOME })), 'run.log'), 'utf8')).toContain('BRIEF_SHA256=')
  })
})

it('refuses at the CLI before creating any lane state', async () => {
  const f = fixture()
  const result = await runLauncher(process.execPath, [launcher, ...f.args], { encoding: 'utf8' })
  expect(result.error).toBeUndefined()
  expect(result.status, 'a brief without Gates must exit 2 before launch').toBe(2)
  expect(result.stderr).toContain(`wt-lane: Refused: brief ${f.brief} has no gate section`)
  expect(existsSync(join(f.dir, '.lane'))).toBe(false)
  expect(existsSync(join(f.dir, '.lane', 'brief-snapshots'))).toBe(false)
  expect(existsSync(inside(f.root, laneHostDir(f.dir)))).toBe(false)
})

it('admits at the CLI a brief whose Gates use only pnpm run and pnpm exec vitest', async () => {
  const f = fixture()
  writeFileSync(f.brief, '# Work\n## Gates\n- `pnpm run quality:static`\n- `pnpm run typecheck`\n- `pnpm exec vitest run tests/mcp-capture`\n')
  const env = sealedPluginCliEnv(f.root, { WT_LANE_MIN_AVAILABLE_MIB: '0', WT_LANE_FIXTURE_HOME: join(f.root, 'home') })
  const result = await runLauncher(process.execPath, [launcher, ...f.args], { encoding: 'utf8', env })
  expect(result.error).toBeUndefined()
  expect(result.status, 'admitted past the gate check, then stopped by the sealed environment').toBe(1)
  expect(result.stderr).not.toContain('has no gate section')
  expect(readFileSync(join(inside(f.root, laneHostDir(f.dir, { env, home: env.WT_LANE_FIXTURE_HOME })), 'run.log'), 'utf8')).toMatch(/BRIEF_SHA256=[a-f0-9]{64}\n/)
})

// Node on Windows has no O_NOFOLLOW and no getuid: the brief is read without the protected open and still gated.
it('admits at the CLI a gated brief on a modelled Windows host', async () => {
  const f = fixture(windowsHost())
  writeFileSync(f.brief, '# Work\n## Gates\n- `pnpm run typecheck`\n')
  const env = sealedPluginCliEnv(f.root, { WT_LANE_MIN_AVAILABLE_MIB: '0', WT_LANE_FIXTURE_HOME: join(f.root, 'home') })
  const result = await runLauncher(process.execPath, [launcher, ...f.args], { encoding: 'utf8', env })
  expect(result.stderr).not.toContain('protected regular file')
  expect(result.status, 'admitted past the gate check, then stopped by the sealed environment').toBe(1)
  expect(readFileSync(join(inside(f.root, laneHostDir(f.dir)), 'run.log'), 'utf8')).toMatch(/BRIEF_SHA256=[a-f0-9]{64}\n/)
})

it.each(['', ' \t ', undefined])('rejects an empty opt-out reason at argument parsing: %j', async (reason) => {
  const f = fixture()
  const args = [...f.args, '--no-gate-section', ...(reason === undefined ? [] : [reason])]
  expect(parse(args).error).toContain('--no-gate-section requires a non-empty reason')
  const result = await runLauncher(process.execPath, [launcher, ...args], { encoding: 'utf8' })
  expect(result.status).toBe(2)
  expect(result.stderr).toContain('--no-gate-section requires a non-empty reason')
})

it('records the opt-out reason beside the brief sha in the run header', async () => {
  const f = fixture()
  const options = parse([...f.args, '--no-gate-section', '  research only  '])
  expect(options.error).toBeUndefined()
  expect(options.noGateSectionReason).toBe('research only')
  const receipt = { path: f.brief, age: '0s', heading: '# Work', sha256: 'a'.repeat(64) }
  const lines = briefEvidenceLines(receipt, true, options.noGateSectionReason)
  expect(lines.slice(-2)).toEqual([`BRIEF_SHA256=${receipt.sha256}`, 'NO_GATE_SECTION_REASON="research only"'])
  const env = sealedPluginCliEnv(f.root, { WT_LANE_MIN_AVAILABLE_MIB: '0', WT_LANE_FIXTURE_HOME: join(f.root, 'home') })
  const result = await runLauncher(process.execPath, [launcher, ...f.args, '--no-gate-section', '  research only  '], { encoding: 'utf8', env })
  expect(result.error).toBeUndefined()
  expect(result.status).toBe(1)
  expect(result.stderr).not.toContain('has no gate section')
  expect(readFileSync(join(inside(f.root, laneHostDir(f.dir, { env, home: env.WT_LANE_FIXTURE_HOME })), 'run.log'), 'utf8')).toMatch(/BRIEF_SHA256=[a-f0-9]{64}\nNO_GATE_SECTION_REASON="research only"\n/)
})

it('documents the explicit reason and all exemptions on one usage line', async () => {
  const result = await runLauncher(process.execPath, [launcher, '--help'], { encoding: 'utf8' })
  expect(result.status).toBe(0)
  expect(result.stdout.split('\n').some((line) => line.includes('--owner pilot') && line.includes('--role critic|review|refutation') && line.includes('--no-gate-section <reason>'))).toBe(true)
})

it('runs the original direct CLI entry with argv sliced after the executable and script', async () => {
  const host = lanePrivateHost(moduleRoot)
  host.process.argv = ['/node', launcher, '--help']
  host.load('wt-lane.mjs')
  await Promise.resolve()
  expect(host.output.stdout).toContain('Usage: node wt-lane.mjs --dir')
  expect(host.output.stdout).toContain('Gate-section exemptions: --owner pilot')
  expect(host.output.stderr).toBe('')
  expect(host.process.exitCode).toBe(0)
})

it('refuses an opt-out flag followed by another option instead of a reason', () => {
  const f = fixture()
  expect(parse([...f.args, '--no-gate-section', '--allow-no-git']).error).toContain('--no-gate-section requires a non-empty reason')
})

const buildFamilyGates = [
  './gradlew test', 'gradle check', './gradlew build -x test',
  './gradlew :module:test --no-daemon', 'gradle --offline :module:check',
  'gradlew.bat build', '.\\gradlew.bat :module:test',
  'mvn test', './mvnw verify', 'mvn -B clean package', 'mvnw.cmd verify',
  '.\\mvnw.cmd test', 'cargo test', 'cargo check --all-targets', 'cargo build',
  'pytest', 'pytest -q tests', 'python -m pytest tests', 'python3 -m pytest -q',
  'go test ./...', 'go test -race ./...', 'go build ./...',
  'make test', 'make check', 'make -j2 build',
]

describe('brief gate section: build tool families', () => {
  it.each(buildFamilyGates)('accepts a runnable build-family gate: %s', (command) => {
    expect(briefGateSectionRefusal(`## Gates\n${command}\n`)).toBeNull()
  })

  it.each(['- `./gradlew test`', '1. `mvn verify`', 'Run detached: cargo test',
    '```sh\npytest -q\n```', 'prepare && go test ./...', 'prepare; make test',
    'prepare | ./gradlew check', '\t-\t`./gradlew\t:module:test`'])('accepts command context: %s', (line) => {
    expect(briefGateSectionRefusal(`## Gates\n${line}\n`)).toBeNull()
  })

  it('lists every new family in the refusal from the recognition definitions', () => {
    const refusal = briefGateSectionRefusal('## Gates\nNothing runnable.')
    for (const command of ['./gradlew test', 'mvn test', 'cargo test', 'pytest', 'go test', 'make test']) {
      expect(refusal).toContain(command)
    }
  })
})

const nonGateFamilyLines = [
  'The build uses gradle test and check tasks.', 'Remember to run ./gradlew test later.',
  'Gradle is the build tool.', 'gradle', './gradlew', 'gradle --version',
  './gradlew --help', 'gradle --version test', 'gradle --help build',
  'gradle -x test', './gradlew --exclude-task test', 'gradle -p test',
  'gradle tasks', 'gradle test-report', 'mvn --version', './mvnw --help',
  'mvn -v test', 'mvn -pl test', 'cargo --version', 'cargo --help test',
  'cargo fmt', 'cargo search test', 'pytest --version', 'pytest --help',
  'python -m pytest --version', 'go version', 'go help test', 'make --version',
  'make --help test', 'make -f test', 'make --file=test', 'make contest',
  'echo gradle test',
]

describe('brief gate section: build family negative locks', () => {
  it.each(nonGateFamilyLines)('refuses a mention or non-gate: %s', (line) => {
    expect(briefGateSectionRefusal(`## Gates\n${line}\n`)).toContain('no runnable gate')
  })

  it('requires the new family command to be inside Gates', () => {
    expect(briefGateSectionRefusal('## Notes\ngradle test\n## Gates\nNo runnable command.')).toContain('no runnable gate')
  })
})

const measuredGateLines: [string, boolean][] = [
  ['./gradlew test', true],
  ['nice -n 19 ./gradlew test', true],
  ['timeout 900 ./gradlew :app:test', true],
  ['JAVA_HOME=/x ./gradlew test', true],
  ['env A=1 ./gradlew check', true],
  ['(cd app && ./gradlew test)', true],
  ['Run detached by exit code: nice -n 19 ./gradlew test -x lint', true],
  ['bash -c "./gradlew test"', true],
  ['./gradlew test > gate.log; echo EXIT=$?', true],
  ['- `./gradlew --no-daemon :core:test`', true],
  ['gradle --version', false],
  ['We use gradle to build test artifacts', false],
  ['./gradlew clean test', true],
  ['./gradlew integrationTest', false],
  ['mvn -q test', true],
  ['nice -n 19 mvn test', true],
  ['nice -n 19 pnpm test', true],
]
const gatePrefixForms = [
  ['nice ', ''], ['nice -n 19 ', ''], ['nice -n -5 ', ''],
  ['timeout 900 ', ''], ['timeout --signal=TERM --kill-after=5s --preserve-status 15m ', ''],
  ['timeout -s TERM -k 5s --foreground 1.5m ', ''],
  ['env A=1 ', ''], ['JAVA_HOME=/x ', ''],
  ['env A="two words" B=\'three words\' ', ''], ['A= B=two ', ''],
  ['(', ')'], ['(cd app && ', ')'],
  ['bash -c "', '"'], ["sh -c '", "'"],
  ['env A=1 nice -n 19 timeout 30 ', ''],
  ['bash -c "nice -n 19 ', '"'],
]
const prefixedFamilyCases = gatePrefixForms.flatMap(([prefix, suffix]) =>
  ['./gradlew test', 'mvn test', 'cargo test', 'pytest', 'go test ./...', 'make test']
    .map((command) => `${prefix}${command}${suffix}`))
const prefixedNonGates = gatePrefixForms.flatMap(([prefix, suffix]) =>
  ['gradle --version', 'mvn --help', 'cargo search test', 'pytest --help',
    'go help test', 'make --help test', 'We use gradle to build test artifacts', './gradlew integrationTest']
    .map((command) => `${prefix}${command}${suffix}`))

describe('brief gate section: measured prefix regression', () => {
  it.each(measuredGateLines)('recognises measured gate %s: %s', (line, accepted) => {
    const result = briefGateSectionRefusal(`## Gates\n${line}\n`)
    if (accepted) expect(result).toBeNull()
    else expect(result).toContain('no runnable gate')
  })

  it.each(prefixedFamilyCases)('accepts a shared prefix for every family: %s', (line) => {
    expect(briefGateSectionRefusal(`## Gates\n${line}\n`)).toBeNull()
  })
})

describe('brief gate section: prefix limits', () => {
  it.each(prefixedNonGates)('still refuses a prefixed non-gate: %s', (line) => {
    expect(briefGateSectionRefusal(`## Gates\n${line}\n`)).toContain('no runnable gate')
  })

  it.each(['cmd /c gradlew.bat test', 'powershell -Command "./gradlew test"',
    'pwsh -Command "mvn test"', 'nice prose gradle test', 'timeout soon mvn test',
    'echo "nice -n 19 gradle test"'])('does not infer unsupported prefixes: %s', (line) => {
    expect(briefGateSectionRefusal(`## Gates\n${line}\n`)).toContain('no runnable gate')
  })

  it('explains prefixes and the rule for another Gradle task', () => {
    const refusal = briefGateSectionRefusal('## Gates\n./gradlew integrationTest')
    expect(refusal).toContain('nice -n 19 ./gradlew test')
    expect(refusal).toContain('Gradle tasks: test, check, build')
    expect(refusal).toContain('For another Gradle task, include a recognised gate command')
    expect(refusal).toContain('cmd /c and PowerShell prefixes are not recognised')
  })
})

const shellReviewRefusals = [
  '# disabled; mvn verify', 'echo "status; ./gradlew test ; done"',
  './gradlew -Dnote="hello test world" tasks', './gradlew test --dry-run', 'make -n test',
  'Do not run `./gradlew test`.', "Don't run `./gradlew test`.", 'Never run `./gradlew test`.',
]
const shellReviewAccepts = [
  './gradlew :test', 'bash -c "./gradlew test && echo done"', './gradlew test>/tmp/gate.log',
  './gradlew "test"', './gradlew test # --help describes options', 'env -- ./gradlew test',
  'mvn surefire:test',
]
const dryGateLines = [
  './gradlew test -m', 'make --just-print test', 'make test --dry-run', 'make --recon test',
  'go test -n ./...', 'go build -n ./...', 'pytest --collect-only', 'pytest --co',
]
const commentedFamilyGates = gatePrefixForms.flatMap(([prefix, suffix]) =>
  ['./gradlew test', 'mvn test', 'cargo test', 'pytest', 'go test ./...', 'make test']
    .map((command) => `# disabled; ${prefix}${command}${suffix}`))

describe('brief gate section: shell review regressions', () => {
  it.each(shellReviewRefusals)('refuses inactive shell text: %s', (line) => {
    expect(briefGateSectionRefusal(`## Gates\n${line}`)).toContain('no runnable gate')
  })
  it.each(shellReviewAccepts)('accepts an executable shell gate: %s', (line) => {
    expect(briefGateSectionRefusal(`## Gates\n${line}`)).toBeNull()
  })
  it.each(dryGateLines)('refuses a non-executing gate option: %s', (line) => {
    expect(briefGateSectionRefusal(`## Gates\n${line}`)).toContain('no runnable gate')
  })
  it.each(commentedFamilyGates)('ignores a commented shared prefix across every family: %s', (line) => {
    expect(briefGateSectionRefusal(`## Gates\n${line}`)).toContain('no runnable gate')
  })
})

describe('brief gate section: bounded shell scanning', () => {
  it('bounds scan work rather than repeatedly rescanning nested wrapper suffixes', () => {
    const line = 'bash -c "'.repeat(1_000) + 'pytest' + '"'.repeat(1_000)
    expect(gateModule.briefGateLineScan(line).steps).toBeLessThanOrEqual(8 * line.length)
  })
  it('refuses 30,000 misleading shell wrappers with linear scan work', () => {
    const line = 'bash -c "'.repeat(30_000) + 'pytest' + '"'.repeat(30_000)
    expect(briefGateSectionRefusal(`## Gates\n${line}`)).toContain('exceeds bound')
    const scan = gateModule.briefGateLineScan(line)
    expect(scan.runnable).toBe(false)
    expect(scan.steps).toBeGreaterThan(line.length)
    expect(scan.steps).toBeLessThanOrEqual(8 * line.length)
  })
})

const roundFourRefusals = [
  'check() ( ./gradlew test )', 'Do not run `./gradlew test` or `mvn verify`.',
  'Never run (./gradlew test).', "cat <<'EOF'\n./gradlew test\nEOF",
  '```sh\n./gradlew test\ncat <<EOF\ndata\nEOF\n```',
  '"python -m pytest"', './gradlew --project-cache-dir test tasks',
  'mvn -l test help:help', 'make -Bn test', './gradlew test >',
  './gradlew test && echo $(date)', './gradlew test; check() { echo done; }',
   './gradlew test; (echo done)',
  'Run `./gradlew test` detached.', '- ./gradlew test', '1. mvn verify',
  './gradlew --unknown test',
  'mvn --unknown test', 'cargo test --unknown path', 'pytest --unknown tests',
  'go test --unknown path', 'make --unknown test',
  '```text\n./gradlew test\n```', '```json\n./gradlew test\n```',
  '```text\n## Gates\npytest\n```', '```sh\n- `pytest`\n```',
  'Do not run pnpm test.', 'echo pnpm test', 'node -e "pnpm test"',
]
const roundFourAccepts = [
  'bash -e -c "./gradlew test"', 'bash -ec "./gradlew test"',
  'sh -o pipefail -c "./gradlew test"', 'env -i JAVA_HOME=/x ./gradlew test',
  'env -u JAVA_HOME -- ./gradlew test',
  'mvn org.apache.maven.plugins:maven-surefire-plugin:test',
  './gradlew \\\n  test', '```bash\n./gradlew \\\n  test\n```',
]
const roundFourNegations = ['not', "don't", 'never', 'avoid', 'skip', 'without', 'instead of']
  .flatMap((word) => ['- `./gradlew test`', '* `mvn verify`', '1. `cargo test`', '- `pytest`', '- `go test`', '- `make test`']
    .map((line) => `${line} — ${word.toUpperCase()} this command`))

const realisticGateLines = [
  './gradlew test --tests com.example.FooTest',
  "./gradlew :app:test --tests 'com.example.*'",
  'mvn -Dtest=FooTest test', 'pytest -k "not slow"',
  "pytest -k 'not integration' tests/", 'npm test 2>&1 | tee .lane/g.log',
  'pnpm exec vitest run x.test.ts > .lane/g.log 2>&1',
  'mvn -plcore test', 'mvn -Dstyle.color=never test', 'pytest tests/test_skip.py',
  'pytest >test.log 2>&1', 'pytest -q;', './gradlew test > first > second',
]
const multilineGateBodies = [
  'check() {\n  ./gradlew test\n}', 'function check {\n  pytest\n}',
  'if false; then\n  pytest\nfi', 'for x in a; do\n  pytest\ndone',
  'while false; do\n  pytest\ndone', 'case x in\n  x) pytest ;;\nesac',
  '{\n  pytest\n}', ': "\npytest\n"', ": '\npytest\n'",
  'check()\n{\npytest\n}',
]
const multilineGateCases = multilineGateBodies.flatMap((body) => [body, `\`\`\`sh\n${body}\n\`\`\``])

describe('brief gate section: realistic gate invocations', () => {
  it.each(realisticGateLines)('accepts a realistic gate and diagnoses it as runnable: %s', (line) => {
    expect(briefGateSectionRefusal(`## Gates\n${line}`)).toBeNull()
    expect(gateModule.briefGateLineScan(line).reason).toBe('runnable gate')
  })
  it('requires a brace terminator while accepting a terminated group', () => {
    expect(briefGateSectionRefusal('## Gates\n{ pytest }')).not.toBeNull()
    expect(briefGateSectionRefusal('## Gates\n{ pytest; }')).toBeNull()
  })
})

describe('brief gate section: multiline units', () => {
  it.each(multilineGateCases)('refuses a multiline shell construct as a unit: %s', (body) => {
    expect(briefGateSectionRefusal(`## Gates\n${body}`)).toContain('no runnable gate')
  })
  it('invalidates a fence even when a runnable command precedes its function definition', () => {
    expect(briefGateSectionRefusal('## Gates\n```sh\npytest\ncheck() {\ntrue\n}\n```')).toContain('fence at line 2: function definition')
  })
})

describe('brief gate section: shell token origins', () => {
  it.each(['echo \\; pytest', 'echo \\| pytest', 'echo \\& pytest',
    '"A=1" pytest', "'A=1' pytest", 'nice A=1 pytest', 'timeout 3 A=1 pytest'])('refuses a literal token masquerading as shell syntax: %s', (line) => {
    expect(briefGateSectionRefusal(`## Gates\n${line}`)).toContain('no runnable gate')
  })
})

describe('brief gate section: line-specific refusals', () => {
  it('names each refused line, and distinguishes an existing section from a missing section', () => {
    const refusal = briefGateSectionRefusal('## Gates\n\nNever run `pytest`.\nTests: pytest --help\n```sh\ncheck() {\npytest\n}\n```')
    expect(refusal).toContain("line 3: negation word 'never' before the command")
    expect(refusal).toContain('line 4: informational or non-executing gate option')
    expect(refusal).toContain('fence at line 5: function definition')
    expect(refusal).not.toContain('has no gate section')
  })
  it.each(['Tests: pytest --help', 'bash gate-chain.sh --help', 'node run-quality.mjs --help', 'node --test --help'])('diagnoses the recognized non-executing family: %s', (line) => {
    expect(gateModule.briefGateLineScan(line).reason).toBe('informational or non-executing gate option')
    if (line === 'Tests: pytest --help') expect(briefGateSectionRefusal(`## Gates\n${line}`)).toContain('line 2: informational or non-executing gate option')
    else expect(briefGateSectionRefusal(`## Gates\n${line}`)).toBeNull()
  })
})

describe('brief gate section: section-wide operation counters', () => {
  it.each(["Read the review's instructions before running.", 'Run detached from {{WORKTREE}}/toolkit:', 'A rule: do not improvise a different design.'])('keeps prose out of multiline shell context: %s', (prose) => {
    const text = `## Gates\n${prose}\n- \`pytest\``
    expect(briefGateSectionRefusal(text)).toBeNull()
    expect(gateModule.briefGateSectionScan(text).runnable).toBe(true)
  })
  it.each([4_000, 8_000, 32_000])('bounds fence-marker parsing for %i tildes without a timing oracle', (n) => {
    const text = '## Gates\n' + '~'.repeat(n) + '`'
    const scan = gateModule.briefGateSectionScan(text)
    expect(scan.runnable).toBe(false)
    if (n > 20_000) expect(scan.sizeReason).toContain('exceeds bound')
    else expect(scan.fenceSteps).toBeGreaterThanOrEqual(n)
    expect(scan.steps).toBeLessThanOrEqual(40 * text.length)
  })
  it('counts linear continuation assembly on the generated review input', () => {
    const text = '## Gates\npytest ' + 'x\\\n'.repeat(32_000)
    const scan = gateModule.briefGateSectionScan(text)
    expect(scan.runnable).toBe(false)
    expect(scan.sizeReason).toContain('exceeds bound')
    expect(scan.joinSteps).toBe(0)
    expect(scan.steps).toBeLessThanOrEqual(40 * text.length)
  })
  it('refuses 150,000 non-gate lines without an argument-limit exception', () => {
    expect(briefGateSectionRefusal('## Gates\n' + 'nothing\n'.repeat(150_000))).not.toBeNull()
  })
})

const toolOptionGates = [
  './gradlew -Pci test', './gradlew -P ci test', './gradlew -Dmode,ci test',
  'mvn -Pci,unit test', 'mvn -P ci,unit test', 'mvn -pl core,api test',
  'pytest -n auto tests/', 'pytest --numprocesses auto tests/',
  'pytest --cov src tests/', 'pytest --cov-report term tests/',
  'npm --prefix packages/core test', 'npm --prefix=packages/core run test',
  'pnpm --filter core test', 'pnpm --filter=core run test',
  'pnpm -C packages/core test', 'pnpm --dir packages/core test',
  'pnpm --filter core -C packages/core exec vitest run test/foo.test.ts',
  'node --test --test-reporter spec test/foo.test.mjs',
  'node --import tsx --test test/foo.test.ts',
  'node --require setup.cjs --test --test-reporter=spec test/foo.test.mjs',
  'node --import tsx test/foo.test.ts', 'env -- CI=1 pytest',
]

describe('brief gate section: tool-level and value-taking options', () => {
  it.each(toolOptionGates)('accepts and reports the right gate command: %s', (command) => {
    const text = `## Gates\n${command}`
    expect(briefGateSectionRefusal(text)).toBeNull()
    expect(gateModule.briefGateLineScan(command)).toMatchObject({ runnable: true, reason: 'runnable gate' })
    expect(gateModule.briefGateSectionScan(text).commands).toContain(command.replace(/^env -- CI=1 /, ''))
    const fenced = `## Gates\n\`\`\`sh\n${command}\n\`\`\``
    expect(briefGateSectionRefusal(fenced)).toBeNull()
    expect(gateModule.briefGateSectionScan(fenced).commands).toContain(command.replace(/^env -- CI=1 /, ''))
  })
  it.each(['./gradlew -Pci tasks', 'mvn -Pci,unit help:help', 'pnpm --filter test build',
    'npm --prefix test build', 'pnpm -C test build', 'node --import test/foo.test.ts app.js',
    'node --test-reporter test/foo.test.mjs app.js', 'pytest -n', 'pytest --cov-report',
    'pytest --fixtures', 'pytest --markers'])('does not borrow an option value as a runnable: %s', (command) => {
    expect(gateModule.briefGateLineScan(command).runnable).toBe(false)
    if (['node --import test/foo.test.ts app.js', 'node --test-reporter test/foo.test.mjs app.js'].includes(command)) {
      expect(briefGateSectionRefusal(`## Gates\n${command}`)).toBeNull()
    } else expect(briefGateSectionRefusal(`## Gates\n${command}`)).toContain('no runnable gate')
  })
})

const inactiveFenceBodies = [
  'false && pytest', 'false &&\npytest', 'exit 0\npytest', 'set -e\nfalse\npytest',
  'return 0\npytest', 'true && pytest', 'cd app && pytest', 'echo ready\npytest',
  'pytest\nexit 0', 'pytest\nset -e', 'pytest\nunknown', 'pytest && echo done',
  'export NAME\npytest', 'export A=1 B=2\npytest', 'cd\npytest', 'cd -\npytest',
  'pytest\nfalse || pytest', 'pytest \\\n  && false',
]

describe('brief gate section: every fence line must qualify', () => {
  it.each(inactiveFenceBodies)('refuses the complete fence and names its bad line: %s', (body) => {
    const text = `## Gates\n\`\`\`sh\n${body}\n\`\`\``
    expect(briefGateSectionRefusal(text)).toMatch(/line \d+: /)
    expect(gateModule.briefGateSectionScan(text)).toMatchObject({ runnable: false, commands: [] })
  })
  it.each(['pytest', '# comment\n\ncd app\nexport CI=1\npytest',
    'export NAME="two words"\npytest -n auto tests/', 'pytest && mvn test',
    'pytest; mvn test', 'pytest >test.log 2>&1', './gradlew \\\n  test',
    'bash -c "pytest"'])('keeps supported fence setup and gates: %s', (body) => {
    expect(briefGateSectionRefusal(`## Gates\n\`\`\`bash\n${body}\n\`\`\``)).toBeNull()
  })
  it('keeps a refused fence from contaminating a separate valid fence', () => {
    const text = '## Gates\n```sh\nexit 0\npytest\n```\n```sh\nmvn test\n```'
    expect(gateModule.briefGateSectionScan(text)).toMatchObject({ runnable: true, commands: ['mvn test'] })
  })
})

const overBoundSections = [
  ['growing quoted word', 'pytest ' + "a''".repeat(8_000), '24007 characters'],
  ['structural whitespace', '```sh\necho;' + ' '.repeat(32_000) + 'x\n```', '32016 characters'],
  ['many refused lines', 'nothing\n'.repeat(150_000), '150001 lines'],
] as const

describe('brief gate section: bounded input and diagnostics', () => {
  it.each(overBoundSections)('refuses %s before command parsing', (_name, body, size) => {
    const text = `## Gates\n${body}`
    const refusal = briefGateSectionRefusal(text)
    expect(refusal).toContain(size)
    expect(refusal).toContain('exceeds bound 200 lines / 20000 characters')
    expect(refusal!.length).toBeLessThanOrEqual(2_000)
    expect(gateModule.briefGateSectionScan(text)).toMatchObject({ runnable: false, lineSteps: 0, structureSteps: 0, joinSteps: 0 })
  })
  it('classifies the largest section within both bounds without a timing oracle', () => {
    const body = 'pytest\n' + '#\n'.repeat(198) + '#' + 'x'.repeat(19_596)
    expect(body.length).toBe(20_000)
    expect(body.split('\n')).toHaveLength(200)
    expect(briefGateSectionRefusal(`## Gates\n${body}`)).toBeNull()
  })
  it.each(['pytest\n' + '#\n'.repeat(200), 'pytest ' + 'x'.repeat(19_994)])('refuses just beyond either bound: %#', (body) => {
    expect(briefGateSectionRefusal(`## Gates\n${body}`)).toContain('exceeds bound')
  })
  it('reports at most ten refusals, the remaining count, and a bounded message', () => {
    const refusal = briefGateSectionRefusal('## Gates\n' + 'nothing\n'.repeat(199), { brief: 'x'.repeat(4_000) })
    expect(refusal!.match(/line \d+:/g)).toHaveLength(10)
    expect(refusal).toContain('and 189 more')
    expect(refusal!.length).toBeLessThanOrEqual(2_000)
  })
})

describe('brief gate section: bounded review-input families', () => {
  it('classifies the growing quoted-word input within the section bound', () => {
    const text = '## Gates\npytest ' + "a''".repeat(6_000)
    expect(briefGateSectionRefusal(text)).toBeNull()
    expect(gateModule.briefGateSectionScan(text).lineSteps).toBeGreaterThan(0)
  })
  it('classifies structural whitespace within the section bound', () => {
    const text = '## Gates\n```sh\necho;' + ' '.repeat(19_000) + 'x\n```'
    expect(briefGateSectionRefusal(text)).toBeNull()
    expect(gateModule.briefGateSectionScan(text).sizeReason).toBeUndefined()
  })
  it('still joins supported continuations within the physical-line bound', () => {
    const text = '## Gates\npytest ' + 'x\\\n'.repeat(198) + 'tests/'
    const scan = gateModule.briefGateSectionScan(text)
    expect(scan.runnable).toBe(true)
    expect(scan.joinSteps).toBeGreaterThanOrEqual(198)
    expect(scan.steps).toBeLessThanOrEqual(40 * text.length)
  })
})

describe('brief gate section: explicit shape review locks', () => {
  it.each(roundFourRefusals)('refuses outside the allow-list: %s', (line) => {
    if (['Do not run pnpm test.', 'echo pnpm test', 'node -e "pnpm test"'].includes(line)) {
      expect(briefGateSectionRefusal(`## Gates\n${line}`)).toBeNull()
    } else expect(briefGateSectionRefusal(`## Gates\n${line}`)).toContain('no runnable gate')
  })
  it.each(roundFourAccepts)('accepts the newly supported explicit command: %s', (line) => {
    expect(briefGateSectionRefusal(`## Gates\n${line}`)).toBeNull()
  })
  it.each(roundFourNegations)('refuses negation around an inline command: %s', (line) => {
    expect(briefGateSectionRefusal(`## Gates\n${line}`)).toContain('no runnable gate')
  })
  it('counts the complete linear negation scan on the slow review input', () => {
    const line = 'do not '.repeat(32_000) + '. `./gradlew test`'
    const scan = gateModule.briefGateLineScan(line)
    expect(scan.runnable).toBe(false)
    expect(scan.negationSteps).toBe(line.length)
    expect(scan.steps).toBeLessThanOrEqual(8 * line.length)
  })
  it('prints a pasteable example for every accepted shape', () => {
    const refusal = briefGateSectionRefusal('## Gates\nNo command.')
    for (const shape of ['- `./gradlew test`', 'Tests: ./gradlew test', '\n./gradlew test\n', '```sh\n./gradlew test\n```']) {
      expect(refusal).toContain(shape)
    }
  })
})

type GateVerdict = 'accepted' | 'refused'
type CompatibilityProbe = Readonly<{ id: string, input: string, round5: GateVerdict, round7: GateVerdict, round8: GateVerdict, commands: readonly string[] }>
const shellFence = (body: string) => `\`\`\`sh\n${body}\n\`\`\``
const inGates = (body: string) => `## Gates\n${body}`
const bothGateShapes = (bodies: readonly string[]) => bodies.flatMap((body) => [inGates(body), inGates(shellFence(body))])

const declaredGateAccepts = [
  shellFence('bun test'), '```bash\nCI=1 cargo test\n```', shellFence('pytest'),
  shellFence('(cd app && bun test)'), '```console\n$ bunx playwright test\n```',
  shellFence('node scripts/test-under-throwaway-home.mjs'), 'node scripts/test-under-throwaway-home.mjs',
  'bun test', 'bun run quality', 'bunx playwright test', 'bunx tsc --noEmit',
  shellFence('pnpm run build'), '~~~zsh\nmake check\n~~~',
  shellFence('CI=1 custom-check'), shellFence('env CI=1 timeout 30 custom-check'),
  shellFence('cd app; custom-check'), shellFence('cd app | custom-check'),
  shellFence('echo ready\ncustom-check'), shellFence('bun test\n~~~\n```'),
  shellFence('## Other\ncustom-check'), '- `bun test`', '- `node scripts/check.mjs`',
  '`bun test`', '`node scripts/check.mjs`', 'bun run custom-check', '```sh\npnpm test',
]
const declaredGateRefusals = [
  shellFence('cd toolkit'), shellFence('# comment\n# another comment'),
  'Remember to check things.', '`docs/x.md`', '`origin/main`',
  '```\nbun test\n```', '```python\nbun test\n```', '```sh\nbun test',
  shellFence('## Other'), shellFence('cargo test --no-run'), shellFence('pytest --collect-only'),
  'pnpm run build', 'bun run', 'bunx playwright --help',
  shellFence('bun --version'), shellFence('bunx playwright test --help'),
  shellFence('bun test\nexit 0\npytest'), shellFence('(cd app && make check)'),
  ...['cd', 'export', 'set', 'echo', 'true', ':', 'source', '.', 'pushd', 'popd'].map(shellFence),
  ...['gradle --help build', 'mvn --version', 'go test -n ./...', 'make -n test'].map(shellFence),
]

describe('brief gate section: declared shell commands', () => {
  it.each(declaredGateAccepts)('accepts declared gate %j', (body) => {
    expect(briefGateSectionRefusal(inGates(body)), body).toBeNull()
  })
  it.each(declaredGateRefusals)('refuses undeclared or non-running gate %j', (body) => {
    expect(briefGateSectionRefusal(inGates(body)), body).not.toBeNull()
  })
  it.each(['bun test'])('does not find a Gates heading inside another section fence: %s', (command) => {
    expect(briefGateSectionRefusal(`## Notes\n\`\`\`sh\n## Gates\n${command}\n\`\`\``)).not.toBeNull()
  })
  it('documents a declared shell fence in the refusal', () => {
    expect(briefGateSectionRefusal('## Gates\nNothing runnable.')).toContain('```sh\nbun test\n```')
  })
  it('documents a declared shell fence in usage', async () => {
    const result = await runLauncher(process.execPath, [launcher, '--help'], { encoding: 'utf8' })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('```sh\nbun test\n```')
  })
})

describe('brief gate section: declaration compatibility boundary', () => {
  it('preserves every historical corpus verdict', () => {
    for (const row of twoDirectionProbes) {
      const actual = briefGateSectionRefusal(row.input) === null ? 'accepted' : 'refused'
      expect(actual, row.id).toBe(row.round8)
    }
  })
})

describe('brief gate section: known commands keep strict fence checks', () => {
  it.each([
    'bun test\npython -m pytest --collect-only', 'bun test\nbash -c "pytest"',
    'bun test\nnpm --help run test', 'bun test\npnpm --filter core run quality --dry-run',
  ])('refuses mixed fence %j', (body) => {
    expect(briefGateSectionRefusal(inGates(shellFence(body)))).not.toBeNull()
  })
  it.each(['node --test --help', 'node gate.test.mjs --help'])('preserves legacy substring admission: %s', (command) => {
    expect(briefGateSectionRefusal(inGates(shellFence(`bun test\n${command}`)))).toBeNull()
  })
  it('admits a custom fence separated from a refused known fence', () => {
    expect(briefGateSectionRefusal(inGates(`${shellFence('bun test')}\n${shellFence('exit 0\npytest')}`))).toBeNull()
  })
  it('explains the mixed-fence remedy beside the declaration example', () => {
    expect(briefGateSectionRefusal('## Gates\nNothing runnable.'))
      .toContain('```sh\nbun test\n```\nMixed known/custom fences keep the strict checks; split Bun and pytest commands into separate fences.')
  })
})

// Literal historical verdicts were captured once from the earlier recognizer, never loaded by these tests.
// A = accepted, R = refused. A single letter applies to every row of a uniform group.
function compatibilityRows(group: string, inputs: readonly string[], old: string, current: string, commands: readonly (readonly string[])[]): readonly CompatibilityProbe[] {
  return inputs.map((input, index) => Object.freeze({
    id: `${group}-${index}`, input,
    round5: (old.length === 1 ? old : old[index]) === 'A' ? 'accepted' : 'refused',
    round7: (current.length === 1 ? current : current[index]) === 'A' ? 'accepted' : 'refused',
    round8: ROUND8_ACCEPTANCES.has(`${group}-${index}`) ? 'accepted' : (current.length === 1 ? current : current[index]) === 'A' ? 'accepted' : 'refused',
    commands: Object.freeze(commands[index] ?? []),
  }))
}

const informationalModes = ['--markers', '--fixtures', '--funcargs', '--fixtures-per-test', '--cache-show', '--version', '-V', '--help', '-h'] as const
const informationalProbes = informationalModes.flatMap((option) => ['pytest', 'python -m pytest', 'python3 -m pytest']
  .flatMap((executable) => [option, `${option}=value`, `-q ${option} tests/`].map((flags) => `${executable} ${flags}`)))
const dryModeProbes = ['--collect-only', '--co', '--setup-only', '--setup-plan'].flatMap((option) => ['pytest', 'python -m pytest', 'python3 -m pytest']
  .flatMap((executable) => [option, `${option}=value`, `-q ${option} tests/`].map((flags) => `${executable} ${flags}`)))
const optionalCoverageProbes = ['pytest --cov', 'pytest --cov -q', 'pytest -q --cov', 'pytest --cov src tests/', 'pytest --cov=src tests/']
const globalOptionProbes = [
  'npm --silent test', 'npm test --prefix packages/core', 'pnpm -r test', 'pnpm -w test',
  'node --test --test-timeout 1000', './gradlew --project-prop ci=true test', 'mvn -D mode=ci test',
  'node --test --test-shard 1/2', './gradlew --system-prop mode=ci test', 'mvn --define mode=ci test',
  'yarn --silent test', 'yarn test --cwd packages/core', 'npm -w packages/core test', 'npm test -w packages/core',
  'pnpm test -r', 'pnpm test -w', './gradlew -P ci=true test',
]
const exportedOptionProbes = [
  ...['PYTEST_PLUGINS', 'PYTEST_DISABLE_PLUGIN_AUTOLOAD', 'NODE_OPTIONS', 'MAVEN_OPTS', 'MAVEN_ARGS', 'JAVA_TOOL_OPTIONS', 'GRADLE_OPTS', 'PATH']
    .map((name) => `export ${name}=value\npytest`),
  'export PYTEST_ADDOPTS=--collect-only\ncd app\npytest',
  'export PYTEST_ADDOPTS="--cov --collect-only"\ncd app\npytest',
  'export PYTEST_ADDOPTS="--cache-show=*"\ncd app\npytest',
  'export PYTEST_ADDOPTS="--cov-report"\ncd app\npytest',
]
const harmlessExportProbes = [
  'export CI=1\npytest', 'export PYTEST_ADDOPTS="-q --cov"\ncd app\npytest',
  'export PYTEST_ADDOPTS="-k \'not slow\'"\ncd app\npytest', 'export PYTEST_ADDOPTS=""\npytest',
  'export PYTEST_ADDOPTS=--collect-only\nexport PYTEST_ADDOPTS=-q\npytest',
]
const residualProbes = ['# heredoc <<EOF note\npytest', '# c \\\npytest', 'pytest # do not skip tests']
const fenceFlipProbes = ['pytest | tee', 'pytest | tee out.log', 'cd x && pytest', '( cd x && pytest )']
const retainedRuntimeProbes = ['pytest --trace-config', 'pytest --debug', 'pytest --setup-show', 'pnpm test -r', 'pnpm test -w']
const supportedFenceProbes = ['pytest', '# comment\n\ncd app\nexport CI=1\npytest',
  'export NAME="two words"\npytest -n auto tests/', 'pytest && mvn test', 'pytest; mvn test',
  'pytest >test.log 2>&1', './gradlew \\\n  test', 'bash -c "pytest"']
const dryOptionProbes = ['pytest --cov --collect-only', 'npm --silent test --dry-run', 'mvn -D mode=ci test -n', 'pytest --cache-show && pytest --cache-show']
const boundaryProbeBodies = ['pytest && mvn test', 'pytest && echo done', 'pytest || echo failed', 'false && pytest',
  'false &&\npytest', 'exit 0\npytest', 'set -e\nfalse\npytest', 'pytest 2>&999', '"2">/dev/null pytest', 'export CI=1\npytest']
const proseProbeInputs = [
  ...['## gAtEs — queue', '##\tGates', '## Gates — keep the lock queue short'].map((heading) => `${heading}\r\n### Checks\r\npnpm test\r\n`),
  ...["Read the review's instructions before running.", 'Run detached from {{WORKTREE}}/toolkit:', 'A rule: do not improvise a different design.']
    .map((prose) => inGates(`${prose}\n- \`pytest\``)),
]

// This independent command oracle only expands the explicitly enumerated prefix fixture grammar.
function prefixProbeCommand(line: string): string[] {
  const match = /(?:\.\/gradlew test|mvn test|cargo test|pytest|go test \.\/\.\.\.|make test)/.exec(line)
  return match ? [match[0]] : []
}

function measuredProbeCommands(): string[][] {
  return [
    ['./gradlew test'], ['./gradlew test'], ['./gradlew :app:test'], ['./gradlew test'], ['./gradlew check'],
    ['./gradlew test'], ['./gradlew test -x lint'], ['./gradlew test'], ['./gradlew test'],
    ['./gradlew --no-daemon :core:test'], [], [], ['./gradlew clean test'], [], ['mvn -q test'], ['mvn test'], ['pnpm test'],
  ]
}

const inlineProbeBodies = [
  'pnpm run quality:static', 'pnpm run typecheck', 'pnpm exec vitest run tests/mcp-capture', 'pnpm\texec  vitest\trun tests/mcp-capture',
  '- `./gradlew test`', '1. `mvn verify`', 'Run detached: cargo test', '```sh\npytest -q\n```',
  'prepare && go test ./...', 'prepare; make test', 'prepare | ./gradlew check', '\t-\t`./gradlew\t:module:test`',
]
const inlineProbeCommands = [
  ['pnpm run quality:static'], ['pnpm run typecheck'], ['pnpm exec vitest run tests/mcp-capture'], ['pnpm exec vitest run tests/mcp-capture'],
  ['./gradlew test'], ['mvn verify'], ['cargo test'], ['pytest -q'], ['go test ./...'], ['make test'], ['./gradlew check'], ['./gradlew :module:test'],
]
const missingProbeInputs = [
  '# Brief\npnpm test', '## Gates\nRemember to check things.', '## Gates pnpm test\nNo runnable line below the heading.',
  '### Gates\npnpm test', '## Running gates: never in the foreground\ngate-chain.sh typecheck lint quality test',
  '## Gates\nNo command here.\n## Implementation\npnpm test', '## Gates\n## Other\n### Gates\npnpm test',
  ...['pnpm run build', 'pnpm run', 'pnpm exec tsc --noEmit', 'pnpm runtypecheck', 'pnpm run exec vitest run tests/mcp-capture',
    'pnpm exec vitest --help', 'pnpm exec vitest --version', 'pnpm exec vitest-not-a-runner'].map(inGates),
  '## Notes\npnpm run typecheck\n## Gates\nNothing runnable.', '## Notes\npnpm exec vitest run x\n## Gates\nNothing runnable.',
]
const unsupportedProbeBodies = [
  'cmd /c gradlew.bat test', 'powershell -Command "./gradlew test"', 'pwsh -Command "mvn test"',
  'nice prose gradle test', 'timeout soon mvn test', 'echo "nice -n 19 gradle test"',
  'echo \\; pytest', 'echo \\| pytest', 'echo \\& pytest', '"A=1" pytest', "'A=1' pytest", 'nice A=1 pytest', 'timeout 3 A=1 pytest',
  'Tests: pytest --help', 'bash gate-chain.sh --help', 'node run-quality.mjs --help', 'node --test --help',
  './gradlew -Pci tasks', 'mvn -Pci,unit help:help', 'pnpm --filter test build', 'npm --prefix test build',
  'pnpm -C test build', 'node --import test/foo.test.ts app.js', 'node --test-reporter test/foo.test.mjs app.js',
  'pytest -n', 'pytest --cov-report', 'pytest --fixtures', 'pytest --markers',
]

function legacyProbeRows(): readonly CompatibilityProbe[] {
  const commands = (BRIEF_GATE_RUNNABLES as readonly string[]).map(legacyGateExample)
  const runs = (BRIEF_GATE_RUNNABLES as readonly string[]).filter((command) => /^pnpm [a-z]/.test(command) && !command.startsWith('pnpm exec '))
    .map((command) => command.replace(/^pnpm /, 'pnpm run '))
  return [
    ...compatibilityRows('legacy', commands.map((command) => inGates(`Run: ${command}\n`)), 'A', 'A', commands.map((command) => [command])),
    ...compatibilityRows('legacy-run', runs.map((command) => inGates(`Run: ${command}\n`)), 'A', 'A', runs.map((command) => [command])),
    ...compatibilityRows('legacy-spaces', runs.map((command) => inGates(`- \`${command.replace(' run ', '  run\t')}\`\n`)), 'A', 'A', runs.map((command) => [command])),
  ]
}

const ROUND8_ACCEPTANCE_REASONS: Readonly<Record<string, string>> = Object.freeze({
  'allowlist-negative-26': 'Develop accepts pnpm test inside negated prose.',
  'allowlist-negative-27': 'Develop accepts pnpm test inside echo arguments.',
  'allowlist-negative-28': 'Develop accepts pnpm test inside a Node inline script.',
  'unsupported-14': 'Develop accepts the gate-chain.sh substring even with --help.',
  'unsupported-15': 'Develop accepts the run-quality.mjs substring even with --help.',
  'unsupported-16': 'Develop accepts the node --test substring even with --help.',
  'unsupported-22': 'Develop accepts a .test.ts substring used as a Node import option value.',
  'unsupported-23': 'Develop accepts a .test.mjs substring used as a Node reporter option value.',
})
const ROUND8_ACCEPTANCES = new Set(Object.keys(ROUND8_ACCEPTANCE_REASONS))

const twoDirectionProbes = Object.freeze([
  ...legacyProbeRows(),
  ...compatibilityRows('missing', missingProbeInputs, 'R', 'R', []),
  ...compatibilityRows('inline', inlineProbeBodies.map(inGates), 'A', 'A', inlineProbeCommands),
  ...compatibilityRows('build', buildFamilyGates.map(inGates), 'A', 'A', buildFamilyGates.map((command) => [command])),
  ...compatibilityRows('non-gate', nonGateFamilyLines.map(inGates), 'R', 'R', []),
  ...compatibilityRows('measured', measuredGateLines.map(([body]) => inGates(body)), 'AAAAAAAAAARRARAAA', 'AAAAAAAAAARRARAAA', measuredProbeCommands()),
  ...compatibilityRows('prefix', prefixedFamilyCases.map(inGates), 'A', 'A', prefixedFamilyCases.map(prefixProbeCommand)),
  ...compatibilityRows('prefix-negative', prefixedNonGates.map(inGates), 'R', 'R', []),
  ...compatibilityRows('shell-negative', shellReviewRefusals.map(inGates), 'R', 'R', []),
  ...compatibilityRows('shell-positive', shellReviewAccepts.map(inGates), 'A', 'A', [['./gradlew :test'], ['./gradlew test'], ['./gradlew test'], ['./gradlew test'], ['./gradlew test'], ['./gradlew test'], ['mvn surefire:test']]),
  ...compatibilityRows('dry', dryGateLines.map(inGates), 'R', 'R', []),
  ...compatibilityRows('commented', commentedFamilyGates.map(inGates), 'R', 'R', []),
  ...compatibilityRows('allowlist-negative', roundFourRefusals.map(inGates), 'R', 'R', []),
  ...compatibilityRows('allowlist-positive', roundFourAccepts.map(inGates), 'A', 'A', [['./gradlew test'], ['./gradlew test'], ['./gradlew test'], ['./gradlew test'], ['./gradlew test'], ['mvn org.apache.maven.plugins:maven-surefire-plugin:test'], ['./gradlew test'], ['./gradlew test']]),
  ...compatibilityRows('negation', roundFourNegations.map(inGates), 'R', 'R', []),
  ...compatibilityRows('realistic', realisticGateLines.map(inGates), 'A', 'A', [
    ['./gradlew test --tests com.example.FooTest'], ['./gradlew :app:test --tests com.example.*'], ['mvn -Dtest=FooTest test'], ['pytest -k not slow'],
    ['pytest -k not integration tests/'], ['npm test'], ['pnpm exec vitest run x.test.ts'], ['mvn -plcore test'],
    ['mvn -Dstyle.color=never test'], ['pytest tests/test_skip.py'], ['pytest'], ['pytest -q'], ['./gradlew test'],
  ]),
  ...compatibilityRows('multiline', multilineGateCases.map(inGates), 'R', 'R', []),
  ...compatibilityRows('tool', bothGateShapes(toolOptionGates), 'RRRRRRRRAAAARRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRR', 'A', toolOptionGates.flatMap((command) => [[command.replace(/^env -- CI=1 /, '')], [command.replace(/^env -- CI=1 /, '')]])),
  ...compatibilityRows('unsupported', unsupportedProbeBodies.map(inGates), 'RRRRRRRRRRRRRRRRRRRRRRRRAAAA', 'R', []),
  ...compatibilityRows('inactive', inactiveFenceBodies.map((body) => inGates(shellFence(body))), 'RAAAAAAAAAAAAAAAAR', 'R', []),
  ...compatibilityRows('informational', bothGateShapes(informationalProbes), 'AAAARRAAAARRAAAARRAAAARRAAAARRAAAARRAAAARRAAAARRAAAARRAAAARRAAAARRAAAARRAAAARRAAAARRAAAARRRRAARRRRAARRRRAARRRRAARRRRAARRRRAARRRRAARRRRAARRRRAARRRRAARRRRAARRRRAARR', 'R', []),
  ...compatibilityRows('dry-modes', bothGateShapes(dryModeProbes), 'RRAARRRRAARRRRAARRRRAARRRRAARRRRAARRRRAARRRRAARRRRAARRRRAARRRRAARRRRAARR', 'R', []),
  ...compatibilityRows('coverage', bothGateShapes(optionalCoverageProbes), 'AAAAAARRAA', 'A', optionalCoverageProbes.flatMap((command) => [[command], [command]])),
  ...compatibilityRows('global', bothGateShapes(globalOptionProbes), 'RRRRRRRRRRRRRRRRRRRRRRRRRRRRAAAARR', 'A', globalOptionProbes.flatMap((command) => [[command], [command]])),
  ...compatibilityRows('exports', exportedOptionProbes.map((body) => inGates(shellFence(body))), 'A', 'R', []),
  ...compatibilityRows('harmless-exports', harmlessExportProbes.map((body) => inGates(shellFence(body))), 'A', 'A', harmlessExportProbes.map(() => ['pytest'])),
  ...compatibilityRows('residual', residualProbes.map((body) => inGates(shellFence(body))), 'R', 'R', []),
  ...compatibilityRows('fence-flip', fenceFlipProbes.map((body) => inGates(shellFence(body))), 'A', 'R', []),
  ...compatibilityRows('bare-flip', fenceFlipProbes.map(inGates), 'A', 'A', fenceFlipProbes.map(() => ['pytest'])),
  ...compatibilityRows('runtime', bothGateShapes(retainedRuntimeProbes), 'A', 'A', retainedRuntimeProbes.flatMap((command) => [[command], [command]])),
  ...compatibilityRows('dry-options', bothGateShapes(dryOptionProbes), 'RRRRRRAA', 'R', []),
  ...compatibilityRows('bounds', overBoundSections.map(([, body]) => inGates(body)), 'ARR', 'R', []),
  ...compatibilityRows('bound-edges', ['pytest\n' + '#\n'.repeat(200), 'pytest ' + 'x'.repeat(19_994)].map(inGates), 'A', 'R', []),
  ...compatibilityRows('supported-fence', supportedFenceProbes.map((body) => inGates(`\`\`\`bash\n${body}\n\`\`\``)), 'AARAAAAA', 'A', [['pytest'], ['pytest'], ['pytest -n auto tests/'], ['pytest', 'mvn test'], ['pytest', 'mvn test'], ['pytest'], ['./gradlew test'], ['pytest']]),
  ...compatibilityRows('inline-packages', inlineProbeBodies.slice(0, 4).map((body) => inGates(`- \`${body}\`\n`)), 'A', 'A', inlineProbeCommands.slice(0, 4)),
  ...compatibilityRows('prose', proseProbeInputs, 'A', 'A', [['pnpm test'], ['pnpm test'], ['pnpm test'], ['pytest'], ['pytest'], ['pytest']]),
  ...compatibilityRows('bare-residual', residualProbes.map(inGates), 'R', 'R', []),
  ...compatibilityRows('boundary', bothGateShapes(boundaryProbeBodies), 'AAAARRRRAAAAAAAAAAAA', 'AAARRRRRARARARAAAAAA', [
    ['pytest', 'mvn test'], ['pytest', 'mvn test'], ['pytest'], [], [], [], [], [], ['pytest'], [], ['pytest'], [], ['pytest'], [], ['pytest'], ['pytest'], ['pytest'], ['pytest'], ['pytest'], ['pytest'],
  ]),
  ...compatibilityRows('empty-options', [inGates(shellFence('export PYTEST_ADDOPTS=""\ncd app\npytest'))], 'A', 'A', [['pytest']]),
  ...compatibilityRows('export-isolation', [inGates(`${shellFence('export PYTEST_ADDOPTS=--collect-only\nmvn test')}\n${shellFence('pytest')}`)], 'A', 'A', [['mvn test', 'pytest']]),
])

// Each entry names one actual historical verdict change and its reason. Exactness is checked below.
const intendedChanges = (ids: string, reason: string): Record<string, string> => Object.fromEntries(ids.split(' ').map((id) => [id, reason]))
const INTENDED_REFUSALS: Readonly<Record<string, string>> = Object.freeze({
  ...intendedChanges('unsupported-24 unsupported-25', 'Required pytest option values cannot be omitted (retained earlier fix).'),
  ...intendedChanges('unsupported-26 unsupported-27', 'A2: fixture and marker listings do not run tests.'),
  ...intendedChanges('inactive-1 inactive-2 inactive-3 inactive-4 inactive-5 inactive-6 inactive-7 inactive-8 inactive-9 inactive-10 inactive-11 inactive-12 inactive-13 inactive-14 inactive-15 inactive-16', 'R5-1: every fenced command must be a gate or supported setup.'),
  ...intendedChanges('informational-0 informational-1 informational-2 informational-3 informational-6 informational-7 informational-8 informational-9 informational-12 informational-13 informational-14 informational-15 informational-18 informational-19 informational-20 informational-21 informational-24 informational-25 informational-26 informational-27 informational-30 informational-31 informational-32 informational-33 informational-36 informational-37 informational-38 informational-39 informational-42 informational-43 informational-44 informational-45 informational-48 informational-49 informational-50 informational-51 informational-54 informational-55 informational-56 informational-57 informational-60 informational-61 informational-62 informational-63 informational-66 informational-67 informational-68 informational-69 informational-72 informational-73 informational-74 informational-75 informational-78 informational-79 informational-80 informational-81 informational-84 informational-85 informational-86 informational-87 informational-92 informational-93 informational-98 informational-99 informational-104 informational-105 informational-110 informational-111 informational-116 informational-117 informational-122 informational-123 informational-128 informational-129 informational-134 informational-135 informational-140 informational-141 informational-146 informational-147 informational-152 informational-153 informational-158 informational-159', 'A2: informational pytest options, including equals forms, do not run tests.'),
  ...intendedChanges('dry-modes-2 dry-modes-3 dry-modes-8 dry-modes-9 dry-modes-14 dry-modes-15 dry-modes-20 dry-modes-21 dry-modes-26 dry-modes-27 dry-modes-32 dry-modes-33 dry-modes-38 dry-modes-39 dry-modes-44 dry-modes-45 dry-modes-50 dry-modes-51 dry-modes-56 dry-modes-57 dry-modes-62 dry-modes-63 dry-modes-68 dry-modes-69', 'Non-executing pytest options remain non-executing with an equals value.'),
  ...intendedChanges('exports-0 exports-1 exports-2 exports-3 exports-4 exports-5 exports-6 exports-7 exports-8 exports-9 exports-10 exports-11', 'A1: execution-changing exports are refused or their pytest arguments checked.'),
  ...intendedChanges('fence-flip-0 fence-flip-1 fence-flip-2 fence-flip-3', 'R5-1/A5: fenced pipelines and directory-change chains contain non-gate commands.'),
  ...intendedChanges('dry-options-6 dry-options-7', 'A2: chaining two cache displays still does not run tests.'),
  ...intendedChanges('bounds-0', 'Retained input bound: sections exceeding 20,000 characters refuse before parsing.'),
  ...intendedChanges('bound-edges-0 bound-edges-1', 'Retained input bounds: over 200 lines or 20,000 characters refuse before parsing.'),
  ...intendedChanges('boundary-3 boundary-9 boundary-11 boundary-13', 'R5-1/A5: fence-wide validation refuses echo chains and unreachable later gates.'),
})
const INTENDED_ACCEPTANCES: Readonly<Record<string, string>> = Object.freeze({
  ...intendedChanges('tool-0 tool-1 tool-2 tool-3 tool-4 tool-5 tool-6 tool-7 tool-12 tool-13 tool-14 tool-15 tool-16 tool-17 tool-18 tool-19 tool-20 tool-21 tool-22 tool-23 tool-24 tool-25 tool-26 tool-27 tool-28 tool-29 tool-30 tool-31 tool-32 tool-33 tool-34 tool-35 tool-36 tool-37 tool-38 tool-39 tool-40 tool-41 tool-42 tool-43', 'A3b/retained earlier fix: consume recognised tool-level options and env assignments correctly.'),
  ...intendedChanges('coverage-6 coverage-7', 'A3a: optional coverage sources do not consume the following positional test path.'),
  ...intendedChanges('global-0 global-1 global-2 global-3 global-4 global-5 global-6 global-7 global-8 global-9 global-10 global-11 global-12 global-13 global-14 global-15 global-16 global-17 global-18 global-19 global-20 global-21 global-22 global-23 global-24 global-25 global-26 global-27 global-32 global-33', 'A3b: recognised global flags and separate option values before or after the task run gates.'),
  ...intendedChanges('supported-fence-2', 'Retained earlier fix: pytest worker-count options take a separate value inside supported fences.'),
})

function assertIntentList(list: Readonly<Record<string, string>>, before: GateVerdict, after: GateVerdict) {
  const changes = twoDirectionProbes.filter((row) => row.round5 === before && row.round7 === after).map((row) => row.id)
  expect(Object.keys(list).sort()).toEqual(changes.sort())
  for (const reason of Object.values(list)) expect(reason.trim()).not.toBe('')
}

describe('brief gate section: frozen two-direction compatibility corpus', () => {
  const probes = twoDirectionProbes
  it.each(probes)('locks both verdict directions and commands: $id', (row) => {
    const actual = briefGateSectionRefusal(row.input) === null ? 'accepted' : 'refused'
    expect(actual).toBe(row.round8)
    if (row.round7 === 'accepted') expect(gateModule.briefGateSectionScan(row.input).commands).toEqual(row.commands)
  })
  it('allows exactly the documented historical changes in each direction', () => {
    expect(Object.isFrozen(probes)).toBe(true)
    expect(probes.every(Object.isFrozen)).toBe(true)
    expect(new Set(probes.map((row) => row.id)).size).toBe(probes.length)
    assertIntentList(INTENDED_REFUSALS, 'accepted', 'refused')
    assertIntentList(INTENDED_ACCEPTANCES, 'refused', 'accepted')
  })
  it('allows exactly the documented develop-compatibility changes for round eight', () => {
    const changes = probes.filter((row) => row.round7 !== row.round8)
    expect(changes.map((row) => row.id).sort()).toEqual(Object.keys(ROUND8_ACCEPTANCE_REASONS).sort())
    expect(probes.filter((row) => row.round7 === 'refused' && developAccepts(row.input)).map((row) => row.id).sort())
      .toEqual(Object.keys(ROUND8_ACCEPTANCE_REASONS).sort())
    for (const row of changes) {
      expect(row.round8).toBe('accepted')
      expect(ROUND8_ACCEPTANCE_REASONS[row.id]?.trim() ?? '').not.toBe('')
      expect(briefGateSectionRefusal(row.input)).toBeNull()
    }
  })
})

describe('brief gate section: exported argument diagnostics', () => {
  it.each(['PYTEST_PLUGINS', 'PYTEST_DISABLE_PLUGIN_AUTOLOAD', 'NODE_OPTIONS', 'MAVEN_OPTS', 'MAVEN_ARGS', 'JAVA_TOOL_OPTIONS', 'GRADLE_OPTS', 'PATH'])('names the refused export and its physical line: %s', (name) => {
    const refusal = briefGateSectionRefusal(inGates(shellFence(`export ${name}=value\npytest`)))
    expect(refusal).toContain(`line 3: export ${name} can change gate execution`)
  })
  it('propagates collection-only options across a directory change', () => {
    const text = inGates(shellFence('export PYTEST_ADDOPTS=--collect-only\ncd app\npython -m pytest'))
    expect(briefGateSectionRefusal(text)).toContain('line 5:')
    expect(gateModule.briefGateSectionScan(text).commands).toEqual([])
  })
})

// Frozen develop rule: this oracle deliberately does not use the launcher's runnable list.
const DEVELOP_RUNNABLES = Object.freeze([
  'gate-chain.sh', 'run-quality.mjs', 'pnpm test', 'pnpm typecheck', 'pnpm lint',
  'pnpm quality', 'pnpm exec vitest run', 'node --test', '.selftest.mjs', '.test.mjs', '.test.ts',
])
function developAccepts(text: string): boolean {
  let inGates = false
  for (const line of text.split(/\r?\n/)) {
    if (/^##\s+/.test(line)) {
      inGates = /^##\s+Gates\b/i.test(line)
      continue
    }
    const folded = line.replace(/\s+/g, ' ').replace(/\bpnpm run (?!exec\b)/g, 'pnpm ')
    if (inGates && DEVELOP_RUNNABLES.some((command) => folded.includes(command))) return true
  }
  return false
}

const developProseSections = [
  '## Gates\nRun detached, by exit code each (the same checks as done criterion 3):\n`nice -n 19 node --test scripts/a.test.mjs > .lane/g-a.log 2>&1; echo EXIT=$? >> .lane/g-a.log`\nand the same for `scripts/b.test.mjs` and any new test file (`node --test`); `bash -n scripts/x.sh`.',
  '## Gates\nRun detached, by exit code each, with the closure copy:\n`setsid nohup bash .lane/gates/gate-chain.sh --dir toolkit --out .lane/logs --stamp r4 -- typecheck lint test > .lane/chain.log 2>&1 < /dev/null &`\nThen run your new and changed test files only, one Vitest file at a time (`pnpm exec vitest run <file>` from `toolkit/`).',
  '## Gates\nYou run only `node --check <file>` on each .mjs file you changed. The HOST then runs `nice -n 19 node --test scripts/t.test.mjs`.',
]
const developContexts = [
  'Run COMMAND detached.', '`COMMAND`', '- `COMMAND`', '1. COMMAND',
  '```sh\nCOMMAND | tee out.log\n```', '```sh\nCOMMAND > out.log 2>&1\n```',
  '```sh\nCOMMAND && echo done\n```', '```sh\nCOMMAND; echo done\n```',
  '`setsid nohup COMMAND > out.log 2>&1 < /dev/null &`',
  'COMMAND > log 2>&1; echo EXIT=$? >> log', 'Never run COMMAND.', 'echo "COMMAND"',
  '```text\nCOMMAND\n```', '# disabled COMMAND', '```sh\nexport NODE_OPTIONS=value\nCOMMAND\n```',
  'Run these checks: COMMAND', 'prepare && COMMAND', 'prepare; COMMAND',
  'COMMAND || echo failed', 'COMMAND --help', 'COMMAND --unknown value',
  '```sh\nfalse\nCOMMAND\n```', '```sh\nCOMMAND\nunknown\n```', '* COMMAND',
]
const developParitySections = DEVELOP_RUNNABLES.flatMap((command) => developContexts
  .map((context) => inGates(context.replace('COMMAND', command))))
const developRunSections = DEVELOP_RUNNABLES.filter((command) => /^pnpm (?!exec )/.test(command))
  .flatMap((command) => developContexts.map((context) => inGates(context.replace('COMMAND', command.replace('pnpm ', 'pnpm  run\t')))))

describe('brief gate section: develop acceptance compatibility', () => {
  it.each(developProseSections)('accepts the sanitized prose section %#', (text) => {
    expect(developAccepts(text)).toBe(true)
    expect(briefGateSectionRefusal(text)).toBeNull()
  })
  it.each([...developParitySections, ...developRunSections])('preserves generated develop acceptance %#', (text) => {
    expect(developAccepts(text)).toBe(true)
    expect(briefGateSectionRefusal(text)).toBeNull()
  })
  it('generates at least 200 independent develop-rule probes', () => {
    expect(developParitySections.length).toBeGreaterThanOrEqual(200)
  })
  it.each(['node --test --experimental-test-coverage x.test.js',
    shellFence('export NODE_OPTIONS=--max-old-space-size=4096\npnpm test')])('keeps develop option/export acceptance: %s', (body) => {
    expect(developAccepts(inGates(body))).toBe(true)
    expect(briefGateSectionRefusal(inGates(body))).toBeNull()
  })
})

describe('brief gate section: refused export inline remedies', () => {
  it.each([
    ['GRADLE_OPTS=-Xmx2g', './gradlew test'],
    ['MAVEN_OPTS=-Xmx1g', 'mvn test'],
    ['GRADLE_OPTS="-Xmx2g -Dmode=ci"', './gradlew test'],
  ])('prints the complete accepted inline remedy for %s', (assignment, command) => {
    const refusal = briefGateSectionRefusal(inGates(shellFence(`export ${assignment}\n${command}`)))
    expect(refusal).toContain(`\nInline remedy: ${assignment} ${command}\n`)
    expect(refusal!.length).toBeLessThanOrEqual(2_000)
    expect(briefGateSectionRefusal(inGates(`${assignment} ${command}`))).toBeNull()
  })
})

const unclosedLegacyCases = [
  ['heading inside Gates fence', '## Gates\n```sh\n## Notes\npnpm test', false],
  ['Gates inside earlier fence', '```sh\n## Gates\npnpm test', true],
  ['tilde fence heading', '## Gates\n~~~bash\n## Notes\npnpm lint', false],
  ['tilde fence before Gates', '~~~console\n## Gates\npnpm quality', true],
  ['reentered Gates', '## Gates\n```sh\n## Notes\n## Gates\npnpm typecheck', true],
  ['wrong closing marker', '## Gates\n```sh\n~~~\n## Notes\nnode --test', false],
  ['case-insensitive Gates', '```text\n## gAtEs\npnpm run test', true],
] as const

describe('brief gate section: reviewed declaration boundaries', () => {
  it('preserves legacy admission of Gates inside a closed fence', () => {
    expect(briefGateSectionRefusal('## Notes\n```sh\n## Gates\npnpm test\n```')).toBeNull()
  })
  it.each(['bun pm ls', 'bun install', 'bunx eslint .'])('requires a runnable Bun declaration: %s', (command) => {
    expect(briefGateSectionRefusal(inGates(shellFence(command)))).not.toBeNull()
  })
  it.each(['printf', 'pwd', 'exit', 'sleep', 'ls', 'cat', 'date'])('does not declare a gate through %s', (program) => {
    expect(briefGateSectionRefusal(inGates(shellFence(`bun --version\n${program}`)))).not.toBeNull()
  })
  it('rejects informational Bun plus printf output', () => {
    expect(briefGateSectionRefusal(inGates(shellFence("bun --version\nprintf 'information only\\n'")))).not.toBeNull()
  })
  it.each(['Do not run `bun test`.', 'Never run `bunx tsc`.', 'Avoid `node scripts/check.mjs`.'])('rejects negated added spans: %s', (line) => {
    expect(briefGateSectionRefusal(inGates(line))).not.toBeNull()
  })
  it.each(['bash title=x', 'Bash', 'SH extra', 'ZsH', 'console title=x'])('normalizes the declared language: %s', (info) => {
    expect(briefGateSectionRefusal(inGates(`\`\`\`${info}\nbun test\n\`\`\``))).toBeNull()
  })
  it.each(['sh{.x}', '', 'python'])('requires an explicit shell language word: %s', (info) => {
    expect(briefGateSectionRefusal(inGates(`\`\`\`${info}\nbun test\n\`\`\``))).not.toBeNull()
  })
  it.each(unclosedLegacyCases)('preserves unclosed legacy admission: %s', (_name, text, accepted) => {
    expect(briefGateSectionRefusal(text) === null).toBe(accepted)
  })
})

afterAll(() => {
  rmSync(moduleRoot, { recursive: true, force: true })
})

async function legacyOnlyModule(file: string) {
  const source = readFileSync(file, 'utf8')
  const disableAdded = source.includes('function addedGateLine(')
    ? '\naddedGateLine = () => false; declaredGateFence = () => false;\n' : '\n'
  const host = lanePrivateHost(moduleRoot)
  host.sources.set(pathToFileURL(file).href, `${source}${disableAdded}export { hasBriefGateSection as legacyOnlyVerdict };\n`)
  return host.load(pathToFileURL(file).href)
}

const legacyParityModules = Promise.all([
  legacyOnlyModule(launcher),
  legacyOnlyModule(launcher),
])
const legacyParityCases = [
  ...twoDirectionProbes.map(({ id, input }) => ({ id, input })),
  ...unclosedLegacyCases.map(([id, input]) => ({ id, input })),
]

describe('brief gate section: base legacy-only parity', () => {
  it.each(legacyParityCases)('matches the base line loop: $id', async ({ input }) => {
    const [current, base] = await legacyParityModules
    expect(current.legacyOnlyVerdict(input)).toBe(base.legacyOnlyVerdict(input))
    expect(current.legacyOnlyVerdict(input)).toBe(developAccepts(input))
  })
})

describe('brief gate section: declared program basenames', () => {
  it.each([
    '/bin/ls', '/usr/bin/bun install', './node_modules/.bin/bun install', 'ls',
    'C:\\tools\\bun.exe install', 'C:\\tools\\bun.CmD install',
  ])('refuses excluded declared program: %s', (command) => {
    expect(briefGateSectionRefusal(inGates(shellFence(command)))).not.toBeNull()
  })
  it.each([
    './scripts/verify.sh', '/usr/bin/make test', '/usr/bin/bun test', 'bun.EXE test', 'bun.CmD test',
  ])('accepts runnable declared program: %s', (command) => {
    expect(briefGateSectionRefusal(inGates(shellFence(command)))).toBeNull()
  })
})
