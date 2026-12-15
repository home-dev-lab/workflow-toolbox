#!/usr/bin/env node
// wt-lane.mjs -- detached, one-command external opencode lane launcher.

import { appendFileSync, chmodSync, mkdirSync, openSync, existsSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
// readdirSync rides on this line, not the one above: the adopt installer rewrites that one verbatim.
import { readFileSync as readLaneLog, readdirSync } from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants as osConstants } from 'node:os'
import { applyLanePriority } from './lib/host/lane-priority.mjs'
import { laneSuiteLockPriority } from './lib/suite-lock-priority.mjs'
import { callerVerifyDeps, laneWorkerEnv, PNPM_VERIFY_DEPS_SPELLINGS } from './lib/lane-worker-env.mjs'
export { laneWorkerEnv } from './lib/lane-worker-env.mjs'
import { createLaneWorkerState } from './lib/lane-worker-state.mjs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveConsent } from './lib/lane-consent-check-core.mjs'
import { evaluateConsentGate } from './lib/lane-consent-gate-core.mjs'
import { effectiveSkillDiscoveryRefusal, materialiseAllowedSkills, opencodeChildEnv, opencodeSkillFenceRefusal, spawnOpencode, suiteLockCli, verifyEffectiveOpencodeSkillDiscovery, verifyOpencodeSkillFence } from './lib/opencode-skill-fence.mjs'
import { resolveLaneSkillAllowlist } from './lib/lane-skill-allowlist.mjs'
import { laneModelRefusal, resolveRoleVariant, variantRefusal } from './lib/lane-model-allowlist.mjs'
import { appendSupervisorJournal, argvSummary, claimCurrentSupervision, classifyLane, inspectProcess, laneHardBoundAt, latestWorktreeWrite, legacySupervision, processEvidenceStatus, readCurrentSupervision, readLogTail, sameIdentity, shellQuote, supervisionPaths, terminateLane, writeJsonAtomic } from './lib/lane-supervisor-core.mjs'
import { resolvePluginDataDir } from './lib/plugin-data-dir.mjs'
import { hostAdapter } from './lib/host/adapter.mjs'
import { isInvokedDirectly } from './lib/host/entry-guard.mjs'
import { ensureLaneHostDir, laneHostDir, laneHostStateRoot, laneWritablePath, makeReadableLaneBrief, removeReadableLaneBrief } from './lib/host/lane-host-dir.mjs'
import { readWorktreeRegular } from './lib/host/lane-host-dir.mjs'
import { appendLaunchFailure, awaitChildSpawn, spawnWithLaneLogStderr as spawnWorkerWithLaneLogStderr } from './lib/host/lane-host-dir.mjs'
import { laneUnsandboxedAtStart, laneWritableForLaunch } from './lib/host/lane-sandbox.mjs'
import { laneBoundLine, unattendedMaxSeconds, validateLaneTiming } from './lib/lane-deadline-core.mjs'
import { createLaneDeadline } from './lib/host/lane-deadline-worker.mjs'
import { appendLaneReceipt } from './lib/host/lane-diagnostics.mjs'
import { withLaneLaunchAdmission } from './lib/host/lane-launch-admission.mjs'
import { launcherEnvIdentity, launcherId } from './lib/launcher-routing.mjs'
import { createModelObservation } from './lib/host/lane-all-429.mjs'

const DEFAULT_TIMEOUT = 5400
const GRACE_MS = 250
const DEFAULT_DECISION_GRACE = 300
const DEFAULT_MAX_EXTENSIONS = 3
const DEFAULT_IDLE_WINDOW = 1200
const DEFAULT_MAX_BRIEF_AGE = 600
const DEFAULT_MIN_AVAILABLE_MIB = 1024
const DECISION_TRANSITION_BOUND_MS = 5_000
const LAUNCH_LOCK_MAX_AGE_MS = 120_000
const WINDOWS_PROCESS_READ_TIMEOUT_MS = 10_000
const OPENCODE_SPAWN_WAIT_MS = 60_000
const PROCESS_STARTED_AT = Date.now() - process.uptime() * 1000
const PLATFORM = process.platform

async function loadConsentModules() {
  return { resolveConsent, evaluateConsentGate, effectiveSkillDiscoveryRefusal, materialiseAllowedSkills, opencodeChildEnv: laneOpencodeChildEnv, opencodeSkillFenceRefusal, spawnOpencode, verifyEffectiveOpencodeSkillDiscovery, verifyOpencodeSkillFence, resolveLaneSkillAllowlist, laneModelRefusal, resolveRoleVariant, variantRefusal, appendSupervisorJournal, argvSummary, claimCurrentSupervision, classifyLane, inspectProcess, inspectStartedProcess, laneHardBoundAt, latestWorktreeWrite, legacySupervision, processEvidenceStatus, readCurrentSupervision, readLogTail, sameIdentity, shellQuote, supervisionPaths, terminateLane, writeJsonAtomic, resolvePluginDataDir, hostAdapter, suiteLockCli: suiteLockCli() }
}

async function loadIntegrationModule() {
  return import('./lib/lane-integrate.mjs')
}

const ATTACH_REMOVED = '--attach was removed: compose the extra text into the brief file, or expose a read-only path to the lane with WT_LANE_SANDBOX_READ'

const gateOptionSet = (text) => new Set(text.split(' '))
const PYTEST_INFORMATIONAL = gateOptionSet('--markers --fixtures --funcargs --fixtures-per-test --cache-show --version -V --help -h')
const BRIEF_GATE_FAMILIES = Object.freeze([
  { legacy: ['gate-chain.sh', 'run-quality.mjs'] },
  { legacy: ['pnpm test', 'pnpm typecheck', 'pnpm lint', 'pnpm quality', 'pnpm exec vitest run'] },
  { legacy: ['node --test', '.selftest.mjs', '.test.mjs', '.test.ts'] },
  {
    example: 'bun test | bun run <script>', command: /^bun(?: |$)/, extension: true,
    tasks: /^(?:test|run)$/, firstTask: true,
    informational: /^(?:--help|--version|-h|-v)$/, dryRun: /^--dry-run$/,
  },
  {
    example: 'bunx playwright test | bunx tsc --noEmit', command: /^bunx(?: |$)/, extension: true,
    tasks: /^(?:playwright|tsc)$/, firstTask: true,
    informational: /^(?:--help|--version|-h|-v)$/, dryRun: /^--dry-run$/,
  },
  {
    example: './gradlew test | gradle check | gradlew.bat build (also :module:task)',
    command: /^(?:\.\/gradlew|\.\\gradlew(?:\.bat)?|gradlew(?:\.bat)?|gradle)(?: |$)/,
    tasks: /^:?(?:[\w.-]+:)*(?:test|check|build)$/,
    dryRun: /^(?:--dry-run|-m)$/,
     valueOptions: gateOptionSet('-x -p -c -b -g -I -P -D --project-prop --system-prop --tests --exclude-task --project-dir --project-cache-dir --settings-file --build-file --gradle-user-home --init-script --include-build --console --warning-mode --max-workers --priority --configuration-cache-problems --dependency-verification --update-locks --write-verification-metadata'),
    flags: gateOptionSet('-q -w -i -d -a -S -s -v -V --quiet --warn --info --debug --stacktrace --full-stacktrace --scan --no-scan --daemon --no-daemon --foreground --offline --parallel --no-parallel --continue --continuous --build-cache --no-build-cache --configuration-cache --no-configuration-cache --configure-on-demand --no-configure-on-demand --refresh-dependencies --rerun-tasks --refresh-keys --export-keys --write-locks --no-watch-fs --watch-fs'),
     informational: /^(?:--help|--version|-h|-v|-help|-version)$/,
   },
  {
    example: 'mvn test | ./mvnw verify | mvnw.cmd package',
    command: /^(?:mvn|\.\/mvnw|\.\\mvnw(?:\.cmd)?|mvnw(?:\.cmd)?)(?: |$)/,
    tasks: /^(?:test|verify|package|install|deploy|integration-test|surefire:test|org\.apache\.maven\.plugins:maven-surefire-plugin(?::[\w.-]+)?:test)$/,
     valueOptions: gateOptionSet('-D --define -pl -f -s -gs -l -t -gt -T -rf -P -b -emp --projects --file --settings --global-settings --log-file --toolchains --global-toolchains --threads --resume-from --activate-profiles --builder --encrypt-master-password --encrypt-password'),
     flags: gateOptionSet('-B -q -e -X -N -U -o -am -amd -fae -ff -fn -ntp -nsu -C -c --batch-mode --quiet --errors --debug --non-recursive --update-snapshots --offline --also-make --also-make-dependents --fail-at-end --fail-fast --fail-never --no-transfer-progress --no-snapshot-updates --strict-checksums --lax-checksums'),
     dryRun: /^-n$/,
    informational: /^(?:--help|--version|-h|-v|-help|-version)$/,
  },
  {
    example: 'cargo test | cargo check | cargo build', command: /^cargo(?: |$)/,
    tasks: /^(?:test|check|build|clippy|bench)$/, firstTask: true,
    valueOptions: /^(?:-[pFjZ]|--(?:color|config|manifest-path|target-dir|target|package|exclude|features|jobs|profile|message-format|timings|test|bench|bin|example))$/,
    flags: /^(?:-[qv]+|--(?:all|all-targets|all-features|no-default-features|workspace|release|locked|frozen|offline|lib|bins|tests|benches|examples|no-fail-fast|keep-going))$/,
    informational: /^(?:--help|--version|-h|-V)$/,
    dryRun: /^--no-run$/,
  },
  {
    example: 'pytest (also python -m pytest)', command: /^(?:pytest|python3? -m pytest)(?: |$)/,
     taskless: true, informational: PYTEST_INFORMATIONAL,
    dryRun: /^(?:--collect-only|--co|--setup-only|--setup-plan)$/,
     valueOptions: gateOptionSet('-k -m -c -o -p -r -W -n --numprocesses --dist --cov-report --cov-config --cov-fail-under --maxfail --confcutdir --basetemp --rootdir --override-ini --capture --tb --color --code-highlight --durations --durations-min --junitxml --junit-xml --junit-prefix --import-mode --assert --ignore --ignore-glob --deselect --log-level --log-format --log-date-format --log-file --log-file-level --log-file-format --log-file-date-format --log-cli-level --log-cli-format --log-cli-date-format'),
     optionalValues: gateOptionSet('--cov'),
    flags: gateOptionSet('-q -v -s -x -qq -vv --verbose --quiet --exitfirst --lf --last-failed --ff --failed-first --nf --new-first --cache-clear --disable-warnings --strict-markers --strict-config --strict --showlocals --full-trace --runxfail --pdb --trace --setup-show --setup-plan --pyargs'),
  },
  {
    example: 'go test | go build | go vet', command: /^go(?: |$)/,
    tasks: /^(?:test|build|vet)$/, firstTask: true,
    valueOptions: gateOptionSet('-C -p -o -covermode -coverpkg -mod -modfile -overlay -pkgdir -tags -toolexec -asmflags -buildmode -compiler -gccgoflags -gcflags -ldflags -count -cpu -list -parallel -run -shuffle -skip -timeout -vet -bench -benchtime -blockprofile -blockprofilerate -coverprofile -cpuprofile -memprofile -memprofilerate -mutexprofile -mutexprofilefraction -outputdir -trace -fuzz -fuzztime -fuzzminimizetime'),
    flags: /^(?:-a|-race|-msan|-asan|-cover|-v|-x|-work|-trimpath|-buildvcs|-c|-json|-short|-failfast|-fullpath|-benchmem)$/,
    informational: /^(?:--help|--version|-h)$/,
    dryRun: /^-n$/,
  },
  {
    example: 'make test | make check | make build', command: /^make(?: |$)/,
    tasks: /^(?:test|check|build)$/,
    valueOptions: /^(?:-[fCIoW]|--(?:file|makefile|directory|include-dir|old-file|assume-old|what-if|new-file|assume-new|eval))$/,
    optionalValues: /^(?:-[jl]|--(?:jobs|load-average|max-load))$/,
    flags: gateOptionSet('-b -B -d -e -E -i -k -L -n -p -q -r -R -s -S -t -v -w --always-make --debug --environment-overrides --ignore-errors --keep-going --no-keep-going --check-symlink-times --print-data-base --question --no-builtin-rules --no-builtin-variables --silent --quiet --no-silent --touch --print-directory --no-print-directory --warn-undefined-variables'),
    informational: /^(?:--help|--version|-h|-v)$/,
    dryRun: /^(?:-[nqt]|--just-print|--dry-run|--recon|--question|--touch)$/,
  },
])
// Preserve the released substring rule before applying the added families' explicit grammar.
export const BRIEF_GATE_RUNNABLES = Object.freeze(BRIEF_GATE_FAMILIES.flatMap((family) => family.legacy ?? []))
// `pnpm run <script>` runs the same script as `pnpm <script>`, so a gate line is matched with `run` folded away.
// A script named `exec` is not folded: `pnpm run exec vitest` runs that script, not the pnpm exec command.
const PNPM_RUN_FORM = /\bpnpm run (?!exec\b)/g
const GATE_TIMEOUT_OPTION = /^(?:--(?:foreground|preserve-status|verbose)|--(?:signal|kill-after)=.+|-[sk].+)$/
const GATE_TIMEOUT_VALUE_OPTION = /^(?:--signal|--kill-after|-[sk])$/
const GATE_TIMEOUT_DURATION = /^(?:\d+(?:\.\d+)?|\.\d+)[smhd]?$/
const GATE_ASSIGNMENT = /^[A-Za-z_]\w*=/
const GATE_SECTION_EXEMPTIONS = '--owner pilot; --role critic|review|refutation; --no-gate-section <reason> (read-only work; reason recorded in the run log)'
const LANE_VALUE_OPTIONS = { '--brief-receipt': 'briefReceipt', '--no-gate-section': 'noGateSectionReason', '--launcher-agent': 'launcherAgentId' }
const laneOptionValue = (arg, value) => value ?? (arg === '--launcher-agent' ? '' : null)
const NPM_VERIFY_DEPS_BRIEF = /\b(?:npm_config_verify_deps_before_run|NPM_CONFIG_VERIFY_DEPS_BEFORE_RUN)\b/
const PNPM_VERIFY_DEPS_BRIEF = /\b(?:pnpm_config_verify_deps_before_run|PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN)\b/

function isRunnableGateLine(line) {
  const folded = line.replace(/\s+/g, ' ').replace(PNPM_RUN_FORM, 'pnpm ')
  return BRIEF_GATE_RUNNABLES.some((command) => folded.includes(command))
}

function hasBriefGateSection(text) {
  return hasLegacyBriefGateSection(text) || hasDeclaredBriefGateSection(text)
}

function hasLegacyBriefGateSection(text) {
  let inGates = false
  for (const line of text.split(/\r?\n/)) {
    if (/^##\s+/.test(line)) {
      inGates = /^##\s+Gates\b/i.test(line)
      continue
    }
    if (inGates && isRunnableGateLine(line)) return true
  }
  return false
}

function hasDeclaredBriefGateSection(text) {
  const state = { inGates: false, fence: null, lines: [], runnable: false }
  const metrics = { fenceSteps: 0 }
  const lines = text.split(/\r?\n/)
  for (const line of lines) scanDeclaredGateSectionLine(state, line, metrics)
  return state.runnable && !gateSectionSizeReason(lines)
}

const DECLARED_GATE_LANGUAGES = /^(?:sh|bash|shell|zsh|console)$/
const DECLARED_GATE_BUILTINS = gateOptionSet('cd export set echo true : source . pushd popd printf pwd exit sleep ls cat date')

function scanDeclaredGateSectionLine(state, line, metrics) {
  const marker = gateFenceMarker(line, metrics)
  if (state.fence) {
    if (!gateFenceCloses(marker, state.fence)) { state.lines.push(line); return }
    closeDeclaredGateFence(state)
  } else if (marker) state.fence = marker
  else if (/^##\s+/.test(line)) state.inGates = /^##\s+Gates\b/i.test(line)
  else if (state.inGates) {
    state.runnable ||= addedGateLine(line)
  }
}

function closeDeclaredGateFence(state) {
  if (state.inGates) {
    state.runnable ||= declaredGateFence(state.lines, state.fence)
  }
  state.fence = null
  state.lines = []
}

function addedGateLine(line) {
  if (!/\b(?:bunx?|node)\b/.test(line)) return false
  if (gateShapeNegation(line, gateLineShape(line), { steps: 0, negationSteps: 0 })) return false
  return addedGateCommand(line) || [...line.matchAll(/`([^`]+)`/g)].some((match) => addedGateCommand(match[1]))
}

function addedGateCommand(line) {
  const metrics = { steps: 0, negationSteps: 0 }
  const shape = gateLineShape(line)
  if (!shape) return false
  const commands = gateScriptCommands(shape.text, metrics)
  return !!commands?.some((words) => runnableAddedGate(words.slice(unwrapGateCommand(words)))?.runnable)
}

function declaredGateFence(lines, fence) {
  if (!DECLARED_GATE_LANGUAGES.test(fence.info.trim().split(/\s+/, 1)[0].toLowerCase())) return false
  const metrics = { steps: 0, structureSteps: 0, joinSteps: 0 }
  const entries = lines.map((text, index) => ({ text: text.trim().replace(/^\$ /, ''), number: index + 1 }))
  if (gateBlockReason(entries, metrics, true)) return false
  const joined = gateJoinedLines(entries, metrics, true)
  const commands = joined.flatMap(({ text }) => declaredGateLine(text, metrics))
  if (joined.some(({ text }) => isRunnableGateLine(text)) || commands.some(knownDeclaredGateWords)) {
    return strictDeclaredGateFence(entries, fence)
  }
  return commands.some(declaredGateWords)
}

function declaredGateLine(line, metrics) {
  const text = line.trim()
  if (!text || text.startsWith('#') || /^[-*]\s|^\d+\.\s/.test(text)) return []
  return gateScriptCommands(text, metrics) ?? []
}

function strictDeclaredGateFence(entries, fence) {
  const metrics = { runnable: false, commands: [], refusals: [], remedies: [],
    steps: 0, structureSteps: 0, joinSteps: 0, lineSteps: 0 }
  scanGateBlock(entries, { ...fence, accepted: true }, metrics)
  return metrics.runnable
}

function knownDeclaredGateWords(words) {
  const command = words.slice(unwrapGateCommand(words))
  const count = declaredGateProgramWidth(command)
  if (BRIEF_GATE_FAMILIES.some((family) => !family.legacy && !family.extension && family.command.test(command.slice(0, count).join(' ')))) return true
  if (isRunnableGateLine(command.join(' '))) return true
  if (['npm', 'pnpm'].includes(command[0])) return knownDeclaredPackageGate(command)
  const script = ['bash', 'sh'].includes(command[0]) ? gateShellScript(command, 1) : null
  return script !== null && (gateScriptCommands(script, { steps: 0 }) ?? []).some(knownDeclaredGateWords)
}

const declaredGateProgramWidth = (command) => /^python3?$/.test(command[0] ?? '') && command[1] === '-m' && command[2] === 'pytest' ? 3 : 1

function knownDeclaredPackageGate([program, ...args]) {
  const flags = new Set([...PACKAGE_GATE_OPTIONS.flags, ...gateOptionSet('--help --version -h -v --dry-run')])
  const options = { ...packageGateOptions(program), flags, informational: null, dryRun: null }
  const start = gateLeadingOptions(args, options)
  const tail = args.slice(start < 0 ? 0 : start)
  const script = tail[0] === 'run' ? tail[1] : tail[0]
  return /^(?:test|typecheck|lint|quality)(?::[\w-]+)?$/.test(script ?? '')
}

function declaredGateWords(words) {
  const command = words.slice(unwrapGateCommand(words))
  const program = (command[0] ?? '').split(/[\\/]/).pop().replace(/\.(?:exe|cmd)$/i, '')
  if (!program || DECLARED_GATE_BUILTINS.has(program)) return false
  if (/^bunx?$/.test(program)) return !!runnableAddedGate([program, ...command.slice(1)])?.runnable
  return true
}

function gateOptionWidth(args, i, family) {
  const arg = args[i]
  if (gateOptionRejected(arg, family)) return -1
  if (arg.includes('=')) return 1
  return gateOptionArgumentWidth(args, i, family)
}

function gateOptionArgumentWidth(args, i, family) {
  const arg = args[i]
  if (gateOptionMatches(family.valueOptions, arg)) return gateValuePresent(args, i) ? 2 : -1
  if (gateOptionMatches(family.optionalValues, arg)) return arg === '--cov' ? 1 : gateOptionalValueWidth(args, i)
  if (gateOptionMatches(family.flags, arg)) return 1
  if (gateAttachedValueOption(family, arg)) return 1
  const bundled = gateBundledOption(args, i, family)
  if (bundled !== null) return bundled
  // Unknown options cannot borrow a possible task as their value.
  return gateValuePresent(args, i) ? -1 : 1
}

function gateAttachedValueOption(family, arg) {
  if (!arg.startsWith('-') || arg.startsWith('--')) return false
  // Recognised short option names are at most four characters, including the dash.
  for (let end = 2; end < Math.min(arg.length, 5); end++) {
    if (gateOptionMatches(family.valueOptions, arg.slice(0, end))) return true
  }
  return false
}
const gateOptionalValueWidth = (args, i) => /^\d/.test(args[i + 1] ?? '') ? 2 : 1

const gateOptionRejected = (arg, family) => gateOptionMatches(family.informational, arg.split('=', 1)[0]) || family.dryRun?.test(arg.split('=', 1)[0])
const gateOptionMatches = (options, arg) => options instanceof Set ? options.has(arg) : options?.test(arg)
function gateBundledOption(args, i, family) {
  const arg = args[i]
  if (!/^-[A-Za-z][A-Za-z0-9]*$/.test(arg)) return null
  for (let j = 1; j < arg.length; j++) {
    const flag = `-${arg[j]}`
    if (gateOptionRejected(flag, family)) return -1
    if (gateOptionMatches(family.valueOptions, flag)) return j + 1 < arg.length ? 1 : -1
    if (gateOptionMatches(family.optionalValues, flag)) return 1
    if (!gateOptionMatches(family.flags, flag)) return null
  }
  return 1
}
const gateValuePresent = (args, i) => args[i + 1] && !args[i + 1].startsWith('-')
const gateFamilyTask = (arg, family) => !!family.tasks?.test(arg)

function runnableGateFamily(args, family) {
  let runnable = !!family.taskless
  let taskSeen = false
  let options = true
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (options && arg === '--') { options = false; continue }
    if (options && arg.startsWith('-')) {
      const width = gateOptionWidth(args, i, family)
      if (width < 0) return { valid: false, runnable: false }
      i += width - 1
    } else {
      if (!family.firstTask || !taskSeen) runnable ||= gateFamilyTask(arg, family)
      taskSeen = true
    }
  }
  return { valid: true, runnable }
}

function unwrapGateTimeout(words, start) {
  let i = start
  while (i < words.length) {
    if (GATE_TIMEOUT_VALUE_OPTION.test(words[i])) i += 2
    else if (GATE_TIMEOUT_OPTION.test(words[i])) i++
    else break
  }
  if (words[i] === '--') i++
  return GATE_TIMEOUT_DURATION.test(words[i] ?? '') ? i + 1 : words.length
}

function unwrapGateEnv(words, start) {
  let i = start
  while (i < words.length) {
    if (words[i] === '--') {
      i++
      while (GATE_ASSIGNMENT.test(words[i] ?? '')) i++
      return i
    }
    if (['-i', '--ignore-environment'].includes(words[i])) i++
    else if (['-u', '--unset'].includes(words[i])) {
      if (!/^[A-Za-z_]\w*$/.test(words[i + 1] ?? '')) return words.length
      i += 2
    } else if (gateEnvAssignment(words[i])) i++
    else break
  }
  return i
}

const gateEnvAssignment = (word) => /^--unset=\w+$/.test(word) || GATE_ASSIGNMENT.test(word)

function unwrapGateCommand(words) {
  let i = 0
  while (words.assignments?.has(i)) i++
  while (i < words.length) {
    const word = words[i]
    if (word === 'env') i = unwrapGateEnv(words, i + 1)
    else if (word === 'nice') {
      i++
      if (words[i] === '-n' && /^[+-]?\d+$/.test(words[i + 1] ?? '')) i += 2
    } else if (word === 'timeout') i = unwrapGateTimeout(words, i + 1)
    else break
  }
  return i
}

function finishGateWord(state) {
  if (!state.started) return
  if (!state.redirect) {
    const word = state.word.join('')
    if (state.assignment && GATE_ASSIGNMENT.test(word)) state.assignments.add(state.words.length)
    state.words.push(word)
  }
  state.word = []
  state.started = false
  state.redirect = false
  state.assignment = true
  state.equals = false
}

function finishGateCommand(state) {
  const missingOperand = state.redirect && !state.started
  finishGateWord(state)
  if (missingOperand || !state.words.length) state.invalid = true
  state.words.assignments = state.assignments
  state.commands.push(state.words)
  state.words = []
  state.assignments = new Set()
}

function gateRedirect(text, i, state) {
  if (state.redirect && !state.started) state.invalid = true
  if (state.started && /^\d+$/.test(state.word.join(''))) {
    state.word = []
    state.started = false
  }
  finishGateWord(state)
  state.redirect = true
  let end = i + 1
  if (text[end] === text[i]) end++
  if (text[end] === '&') end++
  return end - 1
}

function gateQuotedCharacter(text, i, state) {
  const char = text[i]
  if (char === state.quote) { state.quote = ''; return i }
  if (state.quote === '"' && char === '\\' && /[$`"\\]/.test(text[i + 1] ?? '')) {
    state.word.push(text[i + 1])
    return i + 1
  }
  state.word.push(char)
  return i
}

function gateShellCharacter(text, i, state) {
  const char = text[i]
  if (/\s/.test(char)) { finishGateWord(state); return i }
  if (char === '#' && !state.started) return text.length
  if (gateQuoteCharacter(char)) return openGateQuote(char, i, state)
  if (char === '\\') return gateEscapedCharacter(text, i, state)
  if (char === '>' || char === '<') return gateRedirect(text, i, state)
  if ([';', '|', '&'].includes(char)) return gateSeparator(text, i, state)
  if (/[(){}]/.test(char)) { state.invalid = true; return i }
  appendGateShellWord(char, state)
  return i
}

function appendGateShellWord(char, state) {
  state.started = true
  state.word.push(char)
  if (char === '=') state.equals = true
}

const gateQuoteCharacter = (char) => char === '"' || char === "'"

function openGateQuote(char, i, state) {
  if (!state.equals) state.assignment = false
  state.quote = char
  state.started = true
  return i
}

function gateEscapedCharacter(text, i, state) {
  const next = text[i + 1]
  state.started = true
  if (!next) { state.invalid = true; return i }
  // Retain supported Windows wrapper paths; shell punctuation always keeps its literal origin.
  if (!/[\s;|&'"\\<>$`]/.test(next)) { state.word.push('\\'); return i }
  if (!state.equals) state.assignment = false
  state.word.push(next)
  return i + 1
}

function gateSeparator(text, i, state) {
  const char = text[i]
  if (char === '&' && text[i + 1] !== '&') state.invalid = true
  if (char === '|' && text[i + 1] === '|') state.invalid = true
  finishGateCommand(state)
  state.trailing = char === ';'
  return char === '&' && text[i + 1] === '&' ? i + 1 : i
}

function tokenizeGateShell(text, metrics) {
  const state = { words: [], word: [], started: false, quote: '', redirect: false,
    commands: [], invalid: false, assignments: new Set(), assignment: true, equals: false, trailing: false }
  let i = 0
  while (i < text.length) {
    const end = state.quote ? gateQuotedCharacter(text, i, state) : gateShellCharacter(text, i, state)
    metrics.steps += Math.min(end + 1, text.length) - i
    i = end + 1
  }
  if (state.words.length || state.started || state.redirect) finishGateCommand(state)
  else if (state.commands.length && !state.trailing) state.invalid = true
  return state.quote || state.invalid ? null : state.commands
}

function gateShellScript(words, start) {
  let i = start
  while (i < words.length) {
    if (words[i] === '-o' || words[i] === '+o') {
      if (!/^(?:pipefail|errexit|nounset)$/.test(words[i + 1] ?? '')) return null
      i += 2
    } else if (/^-[euxvc]+$/.test(words[i])) {
      if (words[i++].includes('c')) return i === words.length - 1 ? words[i] : null
    } else return null
  }
  return null
}

const LEGACY_GATE_OPTIONS = {
  flags: /^(?:--test|--test-only|--test-force-exit|--no-warnings|--run|--coverage)$/,
  valueOptions: gateOptionSet('--dir --out --stamp --lock --test-name-pattern --test-skip-pattern --test-concurrency --test-timeout --test-shard --test-isolation --test-coverage-branches --test-coverage-functions --test-coverage-lines --test-coverage-include --test-coverage-exclude --import --require -r --loader --test-reporter --test-reporter-destination'),
  informational: /^(?:--help|--version|-h|-v)$/,
}

const PACKAGE_GATE_OPTIONS = {
  ...LEGACY_GATE_OPTIONS,
  flags: gateOptionSet('--test --test-only --test-force-exit --no-warnings --run --coverage --silent --quiet --verbose --offline --no-progress --recursive --workspace-root -s -q -r -w'),
  valueOptions: new Set([...LEGACY_GATE_OPTIONS.valueOptions].filter((option) => option !== '-r').concat([...gateOptionSet('--prefix --filter --filter-prod --dir --cwd --workspace -C --registry --cache --store-dir --reporter')])),
  dryRun: /^--dry-run$/,
}

const packageGateOptions = (executable) => executable === 'npm'
  ? { ...PACKAGE_GATE_OPTIONS, valueOptions: new Set([...PACKAGE_GATE_OPTIONS.valueOptions, '-w']) }
  : PACKAGE_GATE_OPTIONS

function gateLeadingOptions(args, family) {
  let i = 0
  while (i < args.length && args[i].startsWith('-')) {
    if (args[i] === '--') return i + 1
    const width = gateOptionWidth(args, i, family)
    if (width < 0) return -1
    i += width
  }
  return i
}

function legacyGateWords(words) {
  const [executable, ...args] = words
  if (['pnpm', 'npm', 'yarn'].includes(executable)) {
    const options = packageGateOptions(executable)
    const start = gateLeadingOptions(args, options)
    if (start < 0) return { valid: false, runnable: false }
    const tail = args.slice(start)
    const script = tail[0] === 'run' ? tail.slice(1) : tail
    const runnable = runnablePnpmGate(script, tail)
    return { ...runnableGateFamily(script, options), runnable: executable === 'npm' ? script[0] === 'test' : runnable }
  }
  return legacyScriptGate(executable, args)
}

const runnablePnpmGate = (script, args) => /^(?:test|typecheck|lint|quality)(?::[\w-]+)?$/.test(script[0] ?? '') || args.slice(0, 3).join(' ') === 'exec vitest run'

function legacyScriptGate(executable, args) {
  const start = executable === 'node' ? gateLeadingOptions(args, LEGACY_GATE_OPTIONS) : 0
  if (start < 0) return { valid: false, runnable: false }
  const script = ['node', 'bash', 'sh'].includes(executable) ? args[start] : executable
  const runnable = /(?:^|[/\\])(?:gate-chain\.sh|run-quality\.mjs)$/.test(script ?? '') ||
    executable === 'node' && (args.slice(0, start).includes('--test') || /\.(?:selftest\.mjs|test\.mjs|test\.ts)$/.test(script ?? ''))
  if (runnable) return { ...runnableGateFamily(args, LEGACY_GATE_OPTIONS), runnable: true }
  return null
}

function runnableGateWords(words, scripts, environment) {
  const start = unwrapGateCommand(words)
  const command = words.slice(start)
  if (!command[0] || /\s/.test(command[0])) return { valid: false, runnable: false }
  const legacy = legacyGateWords(command)
  if (legacy) return legacy
  if (['bash', 'sh'].includes(command[0])) {
    const script = gateShellScript(command, 1)
    if (script !== null) scripts.push(script)
    return { valid: script !== null, runnable: false }
  }
  return runnableBuildGate(command, environment)
}

function runnableBuildGate(command, environment) {
  // Keep the historical diagnostic scan separate from the fence-aware admission extensions.
  for (const family of BRIEF_GATE_FAMILIES.filter((item) => !item.legacy && !item.extension)) {
    // Match executable words individually: one quoted executable containing blanks is not Python.
    const count = command[0]?.match(/^python3?$/) && command[1] === '-m' && command[2] === 'pytest' ? 3 : 1
    if (family.command.test(command.slice(0, count).join(' '))) {
      const extra = gateFamilyEnvironment(family, environment)
      return runnableGateFamily([...extra, ...command.slice(count)], family)
    }
  }
  return { valid: /^(?:cd|echo|printf|true|prepare|tee)$/.test(command[0] ?? ''), runnable: false }
}

function runnableAddedGate(command) {
  const [program, task, script] = command
  if (program === 'node' && /^(?:\.\/)?scripts[/\\].+/.test(task ?? '')) return { valid: true, runnable: true }
  if (program === 'bun' || program === 'bunx') return runnableBunGate(program, task, script, command)
  return null
}

function runnableBunGate(program, task, script, command) {
  const family = BRIEF_GATE_FAMILIES.find((item) => item.command?.test(program))
  const checked = runnableGateFamily(command.slice(1), family)
  const runnable = program === 'bun'
    ? task === 'test' || task === 'run' && !!script && !script.startsWith('-')
    : task === 'tsc' || task === 'playwright' && script === 'test'
  return { valid: checked.valid, runnable: runnable && checked.valid }
}

const gateFamilyEnvironment = (family, environment) => family.taskless ? environment?.pytestAddopts ?? [] : []

const GATE_NEGATIONS = new Set(['not', "don't", 'never', 'avoid', 'skip', 'without'])
function gateLineNegated(line, metrics) {
  let word = []
  let previous = ''
  let negated = ''
  for (let i = 0; i <= line.length; i++) {
    if (i < line.length) { metrics.negationSteps++; metrics.steps++ }
    const char = line[i] ?? ''
    if (/[A-Za-z']/.test(char)) { word.push(char.toLowerCase()); continue }
    if (!word.length) continue
    const current = word.join('')
    if (!negated && GATE_NEGATIONS.has(current)) negated = current
    if (gateInsteadOf(negated, previous, current)) negated = 'instead of'
    previous = current
    word = []
  }
  return negated
}

const gateInsteadOf = (negated, previous, current) => !negated && previous === 'instead' && current === 'of'

function gateLineShape(line) {
  const text = line.trim()
  const list = /^(?:[-*]|\d+\.)\s+/.exec(text)
  if (list) {
    const content = text.slice(list[0].length)
    if (!content.startsWith('`') || content.startsWith('``')) return null
    const end = content.indexOf('`', 1)
    return end > 1 ? { text: content.slice(1, end), before: '', after: content.slice(end + 1) } : null
  }
  const colon = text.indexOf(':')
  if (colon < 0 || !/^[ \t]/.test(text[colon + 1] ?? '')) return { text, before: '', after: '' }
  const words = text.slice(0, colon).split(/[ \t]+/)
  return words.every((word) => /^[A-Za-z]+$/.test(word))
    ? { text: text.slice(colon + 1).trimStart(), before: text.slice(0, colon), after: '' }
    : { text, before: '', after: '' }
}

function gateScriptCommands(script, metrics) {
  let text = script.trim()
  if (text.includes('<<') || text.includes('$(') || text.includes('`')) return null
  // Only a group enclosing the entire command is supported, never a later shell boundary.
  if (text.startsWith('(') && text.endsWith(')')) text = text.slice(1, -1)
  else if (text.startsWith('{') && text.endsWith('}')) {
    text = text.slice(1, -1).trim()
    if (!text.endsWith(';')) return null
    text = text.slice(0, -1)
  }
  return tokenizeGateShell(text, metrics)
}

// The counter includes the full negation scan and bounds all recursive shell-string work.
export function briefGateLineScan(line, options) {
  const metrics = initialGateLineMetrics(line, options)
  const shape = gateScanShape(line, options)
  const negation = gateShapeNegation(line, shape, metrics)
  if (negation) { metrics.reason = negation; return metrics }
  const text = shape?.text
  if (!text) return metrics
  const scripts = [text]
  let runnable = false
  while (scripts.length) {
    const script = scripts.pop()
    if (metrics.steps + script.length > 6 * line.length) return metrics
    const commands = gateScriptCommands(script, metrics)
    if (!commands) { metrics.reason = 'unsupported or malformed shell syntax'; return metrics }
    const result = scanGateCommands(commands, scripts, metrics)
    if (!result.valid) return metrics
    runnable ||= result.runnable
  }
  metrics.runnable = runnable
  if (runnable) metrics.reason = 'runnable gate'
  return metrics
}

const initialGateLineMetrics = (line, options) => ({ runnable: false, commands: [], strict: !!options?.strict, environment: options?.environment, steps: line.length, negationSteps: 0, reason: 'unsupported command shape or no runnable gate' })
const gateScanShape = (line, options) => options?.bare ? { text: line.trim(), before: '', after: '' } : gateLineShape(line)

function scanGateCommands(commands, scripts, metrics) {
  let runnable = false
  for (const words of commands) {
    if (metrics.strict && gateFenceSetup(words, commands.length)) {
      if (!applyGateFenceSetup(words, metrics)) return { valid: false }
      metrics.setup = true
      continue
    }
    const pending = scripts.length
    const result = runnableGateWords(words, scripts, metrics.environment)
    if (!result.valid) { metrics.reason = gateCommandReason(words); return { valid: false } }
    if (gateFenceCommandRefused(metrics, result, scripts, pending, words, commands)) {
      metrics.reason = `fence command '${words[0] ?? ''}' is not a recognised gate, cd <dir>, or plain export NAME=value`
      return { valid: false }
    }
    if (result.runnable) metrics.commands.push(words.slice(unwrapGateCommand(words)).join(' '))
    runnable ||= result.runnable
  }
  return { valid: true, runnable }
}

const gateFenceCommandRefused = (metrics, result, scripts, pending, words, commands) => metrics.strict && !result.runnable && scripts.length === pending && !gateFenceSetup(words, commands.length)

function gateFenceSetup(words, count) {
  if (count !== 1 || words.length !== 2) return false
  if (words[0] === 'cd') return !words[1].startsWith('-')
  return words[0] === 'export' && words.assignments?.has(1)
}

const GATE_UNSUPPORTED_EXPORTS = gateOptionSet('PYTEST_PLUGINS PYTEST_DISABLE_PLUGIN_AUTOLOAD NODE_OPTIONS MAVEN_OPTS MAVEN_ARGS JAVA_TOOL_OPTIONS GRADLE_OPTS PATH')

function applyGateFenceSetup(words, metrics) {
  if (words[0] !== 'export') return true
  const equals = words[1].indexOf('=')
  const name = words[1].slice(0, equals)
  if (GATE_UNSUPPORTED_EXPORTS.has(name)) {
    metrics.unsupportedExport = name
    metrics.reason = `export ${name} can change gate execution; pass checked gate arguments directly instead`
    return false
  }
  if (name !== 'PYTEST_ADDOPTS') return true
  const value = words[1].slice(equals + 1)
  const commands = value.trim() ? tokenizeGateShell(value, metrics) : [[]]
  if (commands?.length !== 1) {
    metrics.reason = 'export PYTEST_ADDOPTS must contain plain pytest arguments'
    return false
  }
  if (metrics.environment) metrics.environment.pytestAddopts = commands[0]
  return true
}

function gateShapeNegation(line, shape, metrics) {
  if (!shape) return gateNegationReason(gateLineNegated(line, metrics), 'before')
  const before = gateLineNegated(shape.before, metrics)
  if (before) return gateNegationReason(before, 'before')
  const comment = gateShellComment(shape.text)
  const after = gateLineNegated(shape.after + comment, metrics)
  if (after) return gateNegationReason(after, 'after')
  // Prose before a command is not a shell invocation; diagnose its instruction words too.
  if (/^(?:do\b|don'?t\b|never\b|avoid\b|skip\b|without\b)/i.test(shape.text)) {
    return gateNegationReason(gateLineNegated(shape.text, metrics), 'before')
  }
  return ''
}

const gateNegationReason = (word, where) => word ? `negation word '${word}' ${where} the command` : ''

function gateShellComment(text) {
  let quote = ''
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (char === '\\' && quote !== "'") { i++; continue }
    if (quote) {
      if (char === quote) quote = ''
      continue
    }
    if (gateQuoteCharacter(char)) quote = char
    else if (gateCommentStarts(text, i)) return text.slice(i + 1)
  }
  return ''
}

const gateCommentStarts = (text, i) => text[i] === '#' && (i === 0 || /\s/.test(text[i - 1]))

function gateCommandReason(words) {
  const command = words.slice(unwrapGateCommand(words))
  if (command.some((word) => PYTEST_INFORMATIONAL.has(word.split('=', 1)[0]) || /^(?:--dry-run|--collect-only|--co|--setup-only|--setup-plan|--no-run)$/.test(word))) {
    return 'informational or non-executing gate option'
  }
  return `unsupported command or ambiguous option value for '${command[0] ?? ''}'`
}

function gateJoinedLines(lines, metrics, bare) {
  const joined = []
  let parts = []
  let number = 0
  for (const entry of lines) {
    const text = parts.length ? entry.text.trimStart() : entry.text
    if (!parts.length) number = entry.number
    metrics.joinSteps += entry.text.length + 1
    const continues = text.endsWith('\\') && (bare || !/^\s*(?:[-*]|\d+\.)\s|^[A-Za-z ]+:\s/.test(text))
    parts.push(continues ? text.slice(0, -1) : text)
    if (continues) continue
    joined.push({ text: parts.join(' '), number })
    parts = []
  }
  if (parts.length) joined.push({ text: parts.join(' '), number })
  return joined
}

function gateStructuralText(text, metrics) {
  let quote = ''
  const plain = []
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    metrics.structureSteps++
    if (char === '\\' && quote !== "'") { i++; metrics.structureSteps++; continue }
    if (quote) {
      if (char === quote) quote = ''
      continue
    }
    if (gateCommentStarts(text, i)) break
    if (gateQuoteCharacter(char)) quote = char
    else plain.push(char)
  }
  return { plain: plain.join(''), quote }
}

function gateBlockReason(lines, metrics, bare) {
  for (const { text } of lines) {
    if (text.includes('<<')) return 'here-document is unsupported'
    const command = gateBlockCommand(text, bare)
    const { plain, quote } = gateStructuralText(command, metrics)
    const structure = gatePlainStructure(plain)
    if (structure) return structure
    if (quote) return 'quote spans physical lines or is unclosed'
    if (/[{}]/.test(plain) && !/^\s*\{.*;\s*\}\s*$/.test(plain)) return 'compound brace command or missing semicolon before }'
  }
  return ''
}

const GATE_COMPOUNDS = gateOptionSet('if then fi for while until do done case esac')
const GATE_SHELL_STARTS = gateOptionSet('env nice timeout bash sh node pnpm npm yarn pytest python python3 mvn cargo go make gradle echo printf cat cd true prepare tee')
const gateFunctionStart = (text) => /^function\s+\w+/.test(text) || /^[A-Za-z_]\w*\s*\(\s*\)/.test(text)

function gatePlainStructure(plain) {
  for (const part of plain.split(/[;&|]/)) {
    const text = part.trimStart()
    if (gateFunctionStart(text)) return 'function definition'
    if (GATE_COMPOUNDS.has(text.match(/^\w+/)?.[0])) return 'compound command'
  }
  return ''
}

function gateBlockCommand(text, bare) {
  if (bare) return text
  if (/^\s*(?:[-*]|\d+\.)\s/.test(text)) return ''
  const command = gateLineShape(text)?.text ?? ''
  if (/^do\s+not\b/i.test(command)) return ''
  // Outside fences, instructions and Markdown are prose, not a shared shell quotation context.
  const first = command.trimStart().split(/\s/, 1)[0]
  if (gateShellBlockStart(first, command)) return command
  return /^\.\/?(?:gradlew|mvnw)|^[A-Za-z_]\w*=/.test(command) ? command : ''
}

const gateShellBlockStart = (first, command) => GATE_SHELL_STARTS.has(first) || GATE_COMPOUNDS.has(first) || gateFunctionStart(command) || /^[{}](?:\s|$)|^:\s/.test(command)

function scanGateBlock(lines, fence, metrics) {
  if (!lines.length && !fence) return
  const reason = gateFenceBlockReason(lines, fence, metrics)
  if (reason) {
    recordGateBlockRefusal(lines, fence, metrics, reason)
    return
  }
  scanGateBlockLines(lines, fence, metrics)
}

function scanGateBlockLines(lines, fence, metrics) {
  let runnable = false
  let refused = false
  const commands = []
  const environment = {}
  const exports = []
  for (const entry of gateJoinedLines(lines, metrics, !!fence)) {
    if (gateFenceLineIgnored(entry, fence)) continue
    const scan = briefGateLineScan(entry.text, { bare: !!fence, strict: !!fence, environment })
    recordGateInlineRemedies(entry, scan, exports, metrics)
    metrics.lineSteps += scan.steps
    runnable ||= scan.runnable
    commands.push(...scan.commands)
    if (gateFenceLineRefused(scan, fence)) {
      refused = true
      metrics.refusals.push(`line ${entry.number}: ${scan.reason}`)
    }
  }
  if (fence && refused) return
  metrics.runnable ||= runnable
  metrics.commands.push(...commands)
}

function recordGateInlineRemedies(entry, scan, exports, metrics) {
  if (scan.unsupportedExport) exports.push(entry.text.trim().replace(/^export\s+/, ''))
  if (!scan.runnable) return
  for (const assignment of exports) {
    const remedy = `${assignment} ${entry.text.trim()}`
    if (briefGateLineScan(remedy).runnable) metrics.remedies.push(`Inline remedy: ${remedy}`)
  }
}

const gateFenceLineIgnored = (entry, fence) => !entry.text.trim() || fence && entry.text.trimStart().startsWith('#')
const gateFenceLineRefused = (scan, fence) => !scan.runnable && !(fence && scan.setup)

const gateFenceBlockReason = (lines, fence, metrics) => fence && !fence.accepted ? 'unsupported fence language' : gateBlockReason(lines, metrics, !!fence)

function recordGateBlockRefusal(lines, fence, metrics, reason) {
  if (fence) metrics.refusals.push(`fence at line ${fence.number}: ${reason}`)
  else for (const entry of lines) if (entry.text.trim()) metrics.refusals.push(`line ${entry.number}: ${reason}`)
}

const gateFenceCloses = (marker, fence) => marker && marker.char === fence.char && marker.width >= fence.width && !marker.info.trim()

function gateFenceMarker(line, metrics) {
  const text = line.trimStart()
  metrics.fenceSteps += line.length + 1
  const char = text[0]
  if (char !== '`' && char !== '~') return null
  let width = 1
  while (text[width] === char) { width++; metrics.fenceSteps++ }
  if (width < 3) return null
  const info = text.slice(width)
  metrics.fenceSteps += info.length
  return info.includes('`') ? null : { char, width, info }
}

function scanGateSectionLines(lines, metrics) {
  const state = { inGates: false, fence: null, block: [] }
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i]
    const marker = gateFenceMarker(text, metrics)
    scanGateSectionLine(state, { text, number: i + 1 }, marker, metrics)
  }
  if (state.inGates && !state.fence) scanGateBlock(state.block, null, metrics)
  if (state.inGates && state.fence) metrics.refusals.push(`fence at line ${state.fence.number}: unclosed fence`)
}

function scanGateSectionLine(state, entry, marker, metrics) {
  if (state.fence) return scanGateFenceLine(state, entry, marker, metrics)
  if (marker) {
    if (state.inGates) scanGateBlock(state.block, null, metrics)
    state.block = []
    state.fence = { ...marker, number: entry.number, accepted: /^(?:sh|bash|shell)?$/.test(marker.info.trim()) }
  } else if (/^##\s+/.test(entry.text)) {
    if (state.inGates) scanGateBlock(state.block, null, metrics)
    state.block = []
    state.inGates = /^##\s+Gates\b/i.test(entry.text)
    metrics.found ||= state.inGates
  } else if (state.inGates) state.block.push(entry)
}

function scanGateFenceLine(state, entry, marker, metrics) {
  if (gateFenceCloses(marker, state.fence)) {
    if (state.inGates) scanGateBlock(state.block, state.fence, metrics)
    state.fence = null
    state.block = []
  } else if (state.inGates) state.block.push(entry)
}

// Counters cover marker scanning, physical-line structure, continuation assembly and command scans.
const GATE_SECTION_MAX_LINES = 200
const GATE_SECTION_MAX_CHARS = 20_000
const GATE_REFUSAL_MAX_CHARS = 2_000

function gateSectionSizeReason(lines) {
  const state = { active: false, fence: null, lines: 0, chars: 0 }
  const metrics = { fenceSteps: 0 }
  for (const line of lines) {
    const marker = gateFenceMarker(line, metrics)
    if (!state.fence && /^##\s+/.test(line)) {
      const reason = gateSectionOverBound(state)
      if (reason) return reason
      state.active = /^##\s+Gates\b/i.test(line)
      state.lines = 0
      state.chars = 0
    } else if (state.active) {
      state.chars += line.length + (state.lines ? 1 : 0)
      state.lines++
    }
    if (state.fence) {
      if (gateFenceCloses(marker, state.fence)) state.fence = null
    } else if (marker) state.fence = marker
  }
  return gateSectionOverBound(state)
}

function gateSectionOverBound(state) {
  if (!state.active || state.lines <= GATE_SECTION_MAX_LINES && state.chars <= GATE_SECTION_MAX_CHARS) return ''
  return `gate section size ${state.lines} lines, ${state.chars} characters exceeds bound ${GATE_SECTION_MAX_LINES} lines / ${GATE_SECTION_MAX_CHARS} characters`
}

export function briefGateSectionScan(text) {
  const metrics = { found: false, runnable: false, commands: [], refusals: [], remedies: [], steps: text.length,
    fenceSteps: 0, joinSteps: 0, structureSteps: 0, lineSteps: 0 }
  const lines = text.split(/\r?\n/)
  const reason = gateSectionSizeReason(lines)
  if (reason) return { ...metrics, found: true, sizeReason: reason, refusals: [reason] }
  scanGateSectionLines(lines, metrics)
  metrics.steps += metrics.fenceSteps + metrics.joinSteps + metrics.structureSteps + metrics.lineSteps
  return metrics
}

export function briefGateSectionRefusal(text, { owner, role, noGateSectionReason, brief = '<path>' } = {}) {
  if (gateSectionExempt(owner, role, noGateSectionReason) || hasBriefGateSection(text)) return null
  const scan = briefGateSectionScan(text)
  if (scan.runnable) return null
  if (scan.sizeReason) return `wt-lane: Refused: ${scan.sizeReason}. Shorten the Gates section before launching.`
  const diagnosis = scan.found ? `has a gate section but no runnable gate.\n${[...scan.remedies, gateRefusalDetails(scan.refusals)].join('\n')}` : 'has no gate section.'
  const runnables = BRIEF_GATE_FAMILIES.flatMap((family) => family.legacy ?? [family.example]).join(', ')
  const message = `wt-lane: Refused: brief ${brief.slice(0, 120)} ${diagnosis}\nAdd a repository gate:\n## Gates\nAccepted shapes:\n- \`./gradlew test\`\nTests: ./gradlew test\n./gradlew test\n\`\`\`sh\n./gradlew test\n\`\`\`\nDeclare commands outside known gate families in a sh, bash, shell, zsh or console fence; example:\n\`\`\`sh\nbun test\n\`\`\`\nMixed known/custom fences keep the strict checks; split Bun and pytest commands into separate fences.\nRecognised runnable gates: ${runnables}, npm test (each pnpm script also as pnpm run <script>).\nPrefixes: nice, timeout, env, VAR=value, groups, bash/sh -c; example: nice -n 19 ./gradlew test. cmd /c and PowerShell prefixes are not recognised.\nGradle tasks: test, check, build (also :module:task). For another Gradle task, include a recognised gate command in Gates.\nExemptions: ${GATE_SECTION_EXEMPTIONS}.`
  return message.slice(0, GATE_REFUSAL_MAX_CHARS)
}

const gateSectionExempt = (owner, role, reason) => owner === 'pilot' || ['critic', 'review', 'refutation'].includes(role) || reason?.trim()

function gateRefusalDetails(refusals) {
  const shown = refusals.slice(0, 10).map((reason) => reason.length > 85 ? `${reason.slice(0, 82)}...` : reason)
  if (refusals.length > shown.length) shown.push(`and ${refusals.length - shown.length} more`)
  return shown.join('\n')
}

function laneGateSectionChoiceError(out) {
  if (!Object.hasOwn(out, 'noGateSectionReason')) return null
  const reason = out.noGateSectionReason?.trim()
  if (!reason || reason.startsWith('--')) return '--no-gate-section requires a non-empty reason for read-only work'
  out.noGateSectionReason = reason
  return null
}

function launchBriefRefusal(briefEvidence, opts) {
  if (briefEvidence.ageMs > opts.maxBriefAge * 1000 && !opts.acknowledgeStaleBrief) {
    return { code: 1, message: `wt-lane: Refused: brief ${opts.brief} is stale (age=${briefEvidence.age}; maximum=${formatAge(opts.maxBriefAge * 1000)}); refresh or rewrite it for a new round, or add --acknowledge-stale-brief when intentionally resuming this old round.` }
  }
  const text = briefEvidence.bytes.toString('utf8')
  if (NPM_VERIFY_DEPS_BRIEF.test(text) && !PNPM_VERIFY_DEPS_BRIEF.test(text)) {
    process.stderr.write('wt-lane: Warning: pnpm 11 ignores npm_config_verify_deps_before_run; use pnpm_config_verify_deps_before_run=false in the brief (warn-only probation).\n')
  }
  const refusal = briefGateSectionRefusal(text, opts)
  return refusal ? { code: 2, message: refusal } : null
}

function launchRecoveryCondition(reason) {
  if (reason === 'owner process liveness is unknown') return 'its liveness probe returns a known answer; unknown liveness never authorises recovery'
  return reason === 'owner process is still running'
    ? 'its recorded owner has exited or its PID start time has changed'
    : `its owner identity is readable or its age exceeds ${LAUNCH_LOCK_MAX_AGE_MS / 1000}s`
}

function usage() {
  return baseUsage() + '\n       Declare repository commands inside ## Gates with a shell fence, for example:\n```sh\nbun test\n```\n       WT_LANE_ALL_429_MIN_CALLS: positive integer (default 3); stop an observable all-429 lane with exit 123 (reason all-model-calls-429); the stop only works when the lane\'s traffic is model POSTs only.'
}

function baseUsage() {
  return 'Usage: node wt-lane.mjs --dir <project-root>/.claude/worktrees/<name> --model <provider/model> --brief <file> [--max-brief-age 600] [--acknowledge-stale-brief] [--no-gate-section <reason>] [--timeout 5400] [--decision-grace 300] [--max-extensions 3] [--idle-window 1200] [--idle-timeout 0] [--min-available-mib 1024] [--owner session|pilot] [--owner-token <token>] [--log <path>] [--role <role>] [--variant <name>] [--allow-unknown-variant] [--allow-no-git] [--allow-missing-install] [--priority low|normal] [--lock-priority P0|P1|P2]\n       --launcher-agent <id> (fallback WT_LAUNCHER_AGENT) records the delegate recipient; omitted means main. IDs use letters, digits, underscore or hyphen.\n       --lock-priority sets the suite-lock level of every lane gate, with or without a host broker (default: ambient WT_SUITE_LOCK_PRIORITY, else P2).\n       Unattended maximum: (max-extensions + 1) x (timeout + decision-grace) seconds; 22800 s (6 h 20 min) at defaults, plus startup and termination overhead. EXPERIMENTAL: idle enforcement is off unless --idle-timeout is positive.\n       --owner pilot requires --owner-token. The launch refuses a lane dir (or an immediate subdirectory) whose pnpm-lock.yaml, package-lock.json, yarn.lock or bun.lock/bun.lockb has no matching install (pnpm and npm: the install marker; yarn and bun: a node_modules holding a non-dot entry, or for yarn a Plug\'n\'Play .pnp.cjs/.pnp.js); --allow-missing-install skips that check (a docs-only lane, or one that must install inside its sandbox).\n       node wt-lane.mjs integrate --dir <lane-worktree> --into <integration-worktree> --message <file> [--merge-subject <subject>] [--archive-root <dir>] [--pre-remove-check <command...>] [--keep-worktree] [--ci-branch <name> [--remote public] [--authorize-file <path>] [--dispatch <workflow> [--wait]]] [--dry-run] [--force]' + `\n       Gate-section exemptions: ${GATE_SECTION_EXEMPTIONS}.`
  // The threshold applies only to a pinned, sandboxed plain-HTTP loopback model bridge.
}

// The suite-lock level a lane's host broker queues its gates at. Release stays reserved to the main session.
const LOCK_PRIORITY_REFUSED = Symbol('refused lock priority')
function laneLockPriority(value) {
  try {
    const level = laneSuiteLockPriority({ priority: value })
    return level === 'release' ? LOCK_PRIORITY_REFUSED : level
  } catch { return LOCK_PRIORITY_REFUSED }
}

// Preserve only this caller-owned pnpm choice across the model environment filter; the default stays in laneWorkerEnv.
export function laneOpencodeChildEnv(env, model) {
  return { ...opencodeChildEnv(env, model), ...Object.fromEntries(callerVerifyDeps(env)) }
}

// The worker argv that carries a declared --lock-priority to the detached worker; nothing when none was declared.
const laneLockPriorityArgs = (lockPriority) => lockPriority ? ['--lock-priority', lockPriority] : []

// The option values parse() checks after reading argv, in the order it always checked them; normalises
// --lock-priority in place. Returns the first refusal, or null.
function laneChoiceError(out) {
  return laneGateSectionChoiceError(out) ?? laneOwnerChoiceError(out) ?? laneRunChoiceError(out)
}

function laneOwnerChoiceError(out) {
  try { launcherId(out.launcherAgentId) } catch (error) { return error.message }
  if (!Number.isFinite(out.minAvailableMib) || out.minAvailableMib < 0) return '--min-available-mib (or WT_LANE_MIN_AVAILABLE_MIB) must be a non-negative number of MiB'
  if (!['session', 'pilot'].includes(out.owner)) return '--owner must be session or pilot'
  if (out.owner === 'pilot' && !out.ownerToken) return OWNER_TOKEN_REQUIRED
  if (out.role && !['pilot', 'pilotHard', 'orchestrator', 'sdkPilot', 'sdkPilotHard', 'sdkOrchestrator', 'critic', 'code', 'review', 'refutation'].includes(out.role)) return '--role is not a known variant role'
  if (!['low', 'normal'].includes(out.priority)) return '--priority must be low or normal'
  return null
}

function laneRunChoiceError(out) {
  if (out.lockPriority !== null) out.lockPriority = laneLockPriority(out.lockPriority)
  if (out.lockPriority === LOCK_PRIORITY_REFUSED) return '--lock-priority must be P0, P1 or P2; release is reserved to the main session'
  if (out.runId && !/^\d+-\d+$/.test(out.runId)) return 'internal run id is malformed'
  // opencode's built-in effort axis; an unknown name falls back SILENTLY to the default on the opencode side, so it is validated here.
  if (out.variant !== undefined && out.variant !== null && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(out.variant)) return '--variant must be a plain variant name'
  return null
}

// Keep the original check order: the attach probe also runs before --run-id and help.
function readLaneArgument(argv, i, out) {
  const arg = argv[i]
  if (arg === '--dir') out.dir = argv[++i] ?? null
  else if (arg === '--model') out.model = argv[++i] ?? null
  else if (arg === '--brief') out.brief = argv[++i] ?? null
  else if (arg === '--max-brief-age') out.maxBriefAge = Number(argv[++i])
  else return readLaneTimingArgument(arg, argv, i, out)
  return { i }
}

function readLaneTimingArgument(arg, argv, i, out) {
  if (arg === '--acknowledge-stale-brief') out.acknowledgeStaleBrief = true
  else if (Object.hasOwn(LANE_VALUE_OPTIONS, arg)) out[LANE_VALUE_OPTIONS[arg]] = laneOptionValue(arg, argv[++i])
  else if (arg === '--timeout') out.timeout = Number(argv[++i])
  else if (arg === '--decision-grace') out.decisionGrace = Number(argv[++i])
  else if (arg === '--max-extensions') out.maxExtensions = Number(argv[++i])
  else if (arg === '--idle-window') out.idleWindow = Number(argv[++i])
  else if (arg === '--idle-timeout') out.idleTimeout = Number(argv[++i])
  else if (arg === '--min-available-mib') out.minAvailableMib = Number(argv[++i])
  else return readLaneOwnerArgument(arg, argv, i, out)
  return { i }
}

function readLaneOwnerArgument(arg, argv, i, out) {
  if (arg === '--owner') out.owner = argv[++i] ?? null
  else if (arg === '--owner-token') out.ownerToken = argv[++i] ?? null
  else if (arg === '--brief-cleanup-dir') out.briefCleanupDir = argv[++i] ?? null
  else if (arg === '--log') out.log = argv[++i] ?? null
  else return readLaneRoleArgument(arg, argv, i, out)
  return { i }
}

function readLaneRoleArgument(arg, argv, i, out) {
  if (arg === '--role') out.role = argv[++i] ?? null
  else if (arg === '--variant') { out.variant = argv[++i] ?? null; out.variantExplicit = true }
  else if (arg === '--allow-unknown-variant') out.allowUnknownVariant = true
  else if (arg === '--allow-no-git') out.allowNoGit = true
  else if (arg === '--allow-missing-install') out.allowMissingInstall = true
  else if (arg === '--priority') out.priority = argv[++i] ?? null
  else return readSpecialLaneArgument(arg, argv, i, out)
  return { i }
}

function readSpecialLaneArgument(arg, argv, i, out) {
  if (arg === '--lock-priority') { out.lockPriority = String(argv[++i] ?? ''); return { i } }
  if (arg === '--attach' || arg.startsWith('--attach=')) return { result: { error: ATTACH_REMOVED } }
  if (arg === '--run-id') { out.runId = argv[++i] ?? null; return { i } }
  if (arg === '--help' || arg === '-h') return { result: { help: true } }
  return { result: { error: `unknown argument: ${arg}` } }
}

function defaultLaneArguments() {
  const configuredMinimum = process.env.WT_LANE_MIN_AVAILABLE_MIB
  return { dir: null, model: null, brief: null, maxBriefAge: DEFAULT_MAX_BRIEF_AGE, acknowledgeStaleBrief: false, briefReceipt: null, timeout: DEFAULT_TIMEOUT, decisionGrace: DEFAULT_DECISION_GRACE, maxExtensions: DEFAULT_MAX_EXTENSIONS, idleWindow: DEFAULT_IDLE_WINDOW, idleTimeout: 0, minAvailableMib: Number(configuredMinimum?.trim() ? configuredMinimum : DEFAULT_MIN_AVAILABLE_MIB), owner: 'session', ownerToken: null, launcherAgentId: launcherEnvIdentity(), briefCleanupDir: null, log: null, role: null, variantExplicit: false, allowUnknownVariant: false, allowNoGit: false, allowMissingInstall: false, runId: null, priority: 'low', lockPriority: null }
}

export function parse(argv) {
  const out = defaultLaneArguments()
  for (let i = 0; i < argv.length; i += 1) {
    const next = readLaneArgument(argv, i, out)
    if (next.result) return next.result
    i = next.i
  }
  if (!out.dir || !out.model || !out.brief) return { error: 'missing required --dir, --model, or --brief' }
  const timingError = validateLaneTiming(out)
  if (timingError) return { error: timingError }
  const choiceError = laneChoiceError(out)
  if (choiceError) return { error: choiceError }
  return resolveLanePaths(out)
}

function resolveLanePaths(out) {
  out.dir = path.resolve(out.dir)
  out.requestedDir = out.dir
  try { out.dir = realpathSync(out.dir) } catch { /* preserve the existing not-a-directory diagnostic */ }
  out.brief = path.resolve(out.brief)
  for (const [flag, candidate] of [['--brief-cleanup-dir', out.briefCleanupDir], ['--log', out.log]]) {
    if (candidate && (!path.isAbsolute(candidate) || candidate.split(/[\\/]/).includes('..'))) return { error: `${flag} must be absolute and contain no parent traversal` }
  }
  if (out.briefCleanupDir) out.briefCleanupDir = path.resolve(out.briefCleanupDir)
  return resolveLaneWritablePaths(out)
}

function laneWritableLocationError(out, writable) {
  if (out.briefCleanupDir && (laneWritablePath(out.dir, out.briefCleanupDir) || writable(out.briefCleanupDir))) return '--brief-cleanup-dir must be outside the lane worktree and every lane-writable root'
  if (out.log && (laneWritablePath(out.dir, out.log) || writable(out.log))) return '--log must be outside the lane worktree and every lane-writable root'
  return null
}

function resolveLaneWritablePaths(out) {
  let writable
  try { writable = laneWritableForLaunch({ cwd: out.dir, args: ['--dir', out.dir], env: process.env, optionEnv: process.env }) } catch (error) { return { error: `cannot validate lane writable roots: ${error.message}` } }
  const error = laneWritableLocationError(out, writable)
  if (error) return { error }
  const explicitLog = out.log && path.resolve(out.log)
  if (explicitLog && explicitLog.startsWith(`${laneHostStateRoot()}${path.sep}`) && !explicitLog.startsWith(`${laneHostDir(out.dir)}${path.sep}`)) return { error: '--log cannot target another worktree host directory' }
  out.log = path.resolve(out.log ?? path.join(laneHostDir(out.dir), 'run.log'))
  return out
}

function commandOutput(command, args, run) {
  try {
    const result = run(command, args, { encoding: 'utf8', timeout: 3_000, windowsHide: true, env: { PATH: process.env.PATH ?? '', LC_ALL: 'C' } })
    return !result.error && result.status === 0 ? String(result.stdout ?? '') : null
  } catch { return null }
}

export function assertLaunchMemory(worker, minimumMib, readMemory) {
  if (worker) return
  if (minimumMib === 0) return
  const memory = readMemory()
  if (memory.mib === null) throw new Error(`Refused: available memory is unknown (${memory.source}: ${memory.reason}); refusing to launch until the source is readable.`)
  if (memory.mib < minimumMib) throw new Error(`Refused: available memory ${memory.mib} MiB is below the required ${minimumMib} MiB; lower WT_LANE_MIN_AVAILABLE_MIB only after freeing or deliberately budgeting memory.`)
}

function installedLauncherCapabilitiesAvailable(modules) {
  return typeof modules.hostAdapter?.readAvailableMemory === 'function'
    && typeof modules.writeJsonAtomic === 'function'
    && typeof modules.claimCurrentSupervision === 'function'
    && typeof modules.classifyLane === 'function'
    && typeof modules.terminateLane === 'function'
}

function signalExit(signal) {
  const number = osConstants.signals[signal]
  return Number.isSafeInteger(number) ? 128 + number : 1
}

function journalEvidence(commandArgs, pid, pattern, run) {
  const output = commandOutput('journalctl', commandArgs, run)
  if (output === null) return null
  const exactPid = new RegExp(`(?:\\bprocess\\s+|\\bpid[=:]\\s*)${pid}\\b`, 'i')
  return output.split(/\r?\n/).map((line) => line.replace(/[^\t\x20-\x7e]/g, '').trim()).find((line) => exactPid.test(line) && pattern.test(line))?.slice(0, 1000) ?? null
}

export function identifySignalCause(pid, signal, { platform = process.platform, startedAt = Date.now(), run = spawnSync } = {}) {
  if (platform !== 'linux') return { signal, cause: 'unknown' }
  const since = `@${Math.floor(startedAt / 1000)}`
  const earlyoom = journalEvidence(['--no-pager', '-o', 'short-iso', '--since', since, '-u', 'earlyoom'], pid, /(?:sending SIG[A-Z]+ to process|killing process|process killed)/i, run)
  if (earlyoom) return { signal, cause: 'earlyoom', evidence: earlyoom }
  const kernel = journalEvidence(['--no-pager', '-o', 'short-iso', '--since', since, '-k'], pid, /(?:killed process|kill process|oom-kill)/i, run)
  return kernel ? { signal, cause: 'kernel-oom', evidence: kernel } : { signal, cause: 'unknown' }
}

function killedByLines(killedBy) {
  if (killedBy.cause === 'unknown') return [`KILLED_BY=signal ${killedBy.signal}, cause unknown`]
  return [`KILLED_BY=${killedBy.cause} signal ${killedBy.signal}`, `KILL_EVIDENCE=${JSON.stringify(killedBy.evidence)}`]
}

function formatAge(ageMs) {
  const seconds = Math.max(0, Math.floor(ageMs / 1000))
  if (seconds < 60) return `${seconds}s`
  return `${Math.floor(seconds / 60)}m${seconds % 60}s`
}

function readBriefEvidence(file, worktree, requestedDir = worktree) {
  {
    let anchor = path.dirname(file)
    if (laneWritablePath(worktree, file)) {
      anchor = file.startsWith(`${requestedDir}${path.sep}`) ? requestedDir : worktree
    }
    const bytes = readWorktreeRegular(file, null, anchor, { unsandboxed: laneUnsandboxedAtStart() })
    if (bytes === null) throw new Error('brief must be a protected regular file')
    const stat = statSync(file)
    const heading = bytes.toString('utf8').split(/\r?\n/).find((line) => /^#(?:\s|$)/.test(line)) ?? '(no Markdown heading)'
    const ageMs = Math.max(0, Date.now() - stat.mtimeMs)
    return { bytes, path: file, ageMs, age: formatAge(ageMs), heading, sha256: createHash('sha256').update(bytes).digest('hex') }
  }
}

function parseBriefReceipt(encoded) {
  try {
    const receipt = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))
    if (typeof receipt?.path !== 'string' || typeof receipt?.age !== 'string' || typeof receipt?.heading !== 'string' || !/^[0-9a-f]{64}$/.test(receipt?.sha256)) return null
    return receipt
  } catch {
    return null
  }
}

export function windowsImage(command) {
  const executable = String(command || '').replace(/^"([^\"]+)".*$/, '$1')
  return { name: path.win32.basename(executable).toLowerCase().replace(/\.(?:exe|cmd|bat)$/i, ''), path: path.win32.isAbsolute(executable) ? executable : null }
}

export function inspectStartedProcess(inspect, pid, { platform = process.platform, timeoutMs = platform === 'linux' ? 1_000 : 5_000, expectedCommand = null, expectedArgv = null, spawnedAt = Date.now() } = {}) {
  const deadline = Date.now() + timeoutMs
  let candidate = null
  do {
    const remainingMs = deadline - Date.now()
    if (remainingMs <= 0) break
    const identity = inspect(pid, { platform, captureCwd: false, singlePid: platform === 'win32', timeoutMs: remainingMs, recordedArgv: expectedArgv })
    if (identity && identity.argv.length > 0 && Number.isFinite(identity.startTime)) {
      candidate = identity
      if (platform === 'win32') return { identity, unavailable: null }
      const commandLine = identity.argv.length === 1 ? identity.argv[0].trim() : identity.argv[0]
      const executable = commandLine.startsWith('"')
        ? /^"([^"]+)"/.exec(commandLine)?.[1] ?? commandLine
        : commandLine.split(/\s+/, 1)[0]
      const command = path.basename(executable).toLowerCase().replace(/^\(|\)$/g, '')
      if (!['sh', 'bash', 'dash', 'zsh', 'ksh'].includes(command)) {
        const expectedSeen = !expectedCommand || commandLine.replaceAll('^', '').replaceAll('"', '').toLowerCase().includes(String(expectedCommand).replaceAll('"', '').toLowerCase())
        if (platform !== 'darwin' && (platform !== 'win32' || expectedSeen)) return { identity, unavailable: null }
        const captured = inspect(pid, { platform, captureCwd: true })
        if (platform === 'darwin') return { identity: captured ?? identity, unavailable: null }
      }
    } else if (candidate) return { identity: candidate, unavailable: null }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
  } while (Date.now() < deadline)
  if (candidate && platform !== 'win32') return { identity: candidate, unavailable: null }
  if (platform === 'win32' && Array.isArray(expectedArgv) && expectedArgv.length > 0) {
    return { identity: { pid, argv: expectedArgv, startTime: spawnedAt, startTimeApproximate: true, image: windowsImage(expectedCommand ?? expectedArgv[0]), groupId: null, cwd: null }, unavailable: 'unavailable (powershell); using spawn-time identity' }
  }
  const source = platform === 'darwin' ? 'ps' : platform === 'win32' ? 'powershell' : 'proc'
  return { identity: null, unavailable: `unavailable (${source})`, ...(candidate ? { observed: candidate } : {}) }
}

export function inspectLauncherProcess(inspect, pid, { platform = process.platform, ...options } = {}) {
  return inspect(pid, {
    ...options,
    platform,
    ...(platform === 'win32' ? { singlePid: true, timeoutMs: WINDOWS_PROCESS_READ_TIMEOUT_MS } : {}),
  })
}

function captureTimeoutReason(capture) {
  const observed = capture.observed
    ? `last observed argv=${JSON.stringify(capture.observed.argv)} startTime=${capture.observed.startTime}`
    : 'no process identity observed'
  return `process identity capture timed out (${capture.unavailable}; ${observed})`
}

function terminateWindowsTree(pid) {
  const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')
  spawnSync(taskkill, ['/PID', String(pid), '/T', '/F'], { timeout: 5_000, windowsHide: true, stdio: 'ignore' })
}

export function briefEvidenceLines(receipt, upper = false, noGateSectionReason = null) {
  if (!upper) return [`brief=${receipt.path}`, `brief_age=${receipt.age}`, `brief_heading=${receipt.heading}`, `brief_sha256=${receipt.sha256}`]
  return [
    `BRIEF_PATH=${receipt.path}`,
    `BRIEF_AGE=${receipt.age}`,
    `BRIEF_HEADING=${receipt.heading}`,
    `BRIEF_SHA256=${receipt.sha256}`,
    ...(noGateSectionReason ? [`NO_GATE_SECTION_REASON=${JSON.stringify(noGateSectionReason)}`] : []),
  ]
}

// Inlined rather than imported: this file is rewritten by the adopt installer into a standalone
// launcher whose `./lib/` neighbours are resolved from the installed plugin, so a fresh relative
// import here would not resolve. The shared home of this constant is lib/host/hardened-git.mjs.
const HARDENED_GIT_CONFIG = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null']

export function checkGitWorktree(dir) {
  const result = spawnSync('git', [...HARDENED_GIT_CONFIG, '-C', dir, 'rev-parse', '--is-inside-work-tree'], {
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  })
  if (result.error?.code === 'ENOENT') {
    process.stderr.write(`wt-lane: git is unavailable; cannot verify --dir: ${dir}\n`)
    return false
  }
  if (result.stdout.trim() !== 'true') {
    process.stderr.write(`wt-lane: --dir is not inside a git work tree: ${dir}\n`)
    process.stderr.write('wt-lane: expected a directory inside a git work tree.\n')
    process.stderr.write(`wt-lane: remedy: git worktree add ${dir} <branch>, or pass --allow-no-git for a deliberate non-repo lane.\n`)
    return false
  }
  return true
}

// The owner keeps custody of the token: a generated one printed here could land in a log the lane reads.
const OWNER_TOKEN_REQUIRED = `--owner pilot requires --owner-token <token>: without it wt-lane-control can never verify the pilot, so abandon is unreachable; generate one with: node -e "console.log(require('crypto').randomBytes(16).toString('hex'))"`

function shellPath(value) {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.split("'").join("'\\''")}'`
}

// A sandboxed lane has no registry egress, so an install it starts can never finish (and may hold the
// suite lock meanwhile). The launch therefore refuses a project whose lockfile has no matching install,
// for the lane dir and each immediate non-hidden subdirectory. pnpm writes a byte copy of the lockfile
// to node_modules/.pnpm/lock.yaml at install; npm writes node_modules/.package-lock.json. Yarn and bun
// leave no marker: a node_modules holding at least one package entry (a name without a leading dot) is the test,
// and Yarn Plug'n'Play (yarn.lock beside .pnp.cjs or .pnp.js) installs no node_modules at all. Pure fs, inlined for the same reason as HARDENED_GIT_CONFIG above.
// A Windows checkout with core.autocrlf writes pnpm-lock.yaml with CRLF while pnpm's own copy stays LF:
// line ends are the only difference ignored.
function lineEndsLf(bytes) {
  return bytes.toString('utf8').replace(/\r\n/g, '\n')
}

// Lockfile kinds in precedence order; the first one present in a directory decides. pnpm and npm record a
// marker at install, so their checks test that marker, not that each package is usable; yarn and bun leave none, so a node_modules holding a package entry is the proof.
const INSTALL_KINDS = [
  { lockfiles: ['pnpm-lock.yaml'], command: 'pnpm install --frozen-lockfile', problem: pnpmInstallProblem },
  { lockfiles: ['package-lock.json'], command: 'npm ci', problem: npmInstallProblem },
  { lockfiles: ['yarn.lock'], command: 'yarn install --frozen-lockfile', problem: yarnInstallProblem },
  { lockfiles: ['bun.lock', 'bun.lockb'], command: 'bun install --frozen-lockfile', problem: nodeModulesProblem },
]

function pnpmInstallProblem(fs, candidate) {
  const installed = path.join(candidate, 'node_modules', '.pnpm', 'lock.yaml')
  if (!fs.existsSync(installed)) return 'node_modules/.pnpm/lock.yaml is missing'
  const same = lineEndsLf(fs.readFileSync(installed)) === lineEndsLf(fs.readFileSync(path.join(candidate, 'pnpm-lock.yaml')))
  return same ? null : 'node_modules/.pnpm/lock.yaml differs from pnpm-lock.yaml'
}

function npmInstallProblem(fs, candidate) {
  return fs.existsSync(path.join(candidate, 'node_modules', '.package-lock.json')) ? null : 'node_modules/.package-lock.json is missing'
}

function yarnInstallProblem(fs, candidate) {
  const pnp = ['.pnp.cjs', '.pnp.js'].some((name) => fs.existsSync(path.join(candidate, name)))
  return pnp ? null : nodeModulesProblem(fs, candidate)
}

function nodeModulesProblem(fs, candidate) {
  let entries = []
  try { entries = fs.readdirSync(path.join(candidate, 'node_modules')) } catch { /* absent counts as empty */ }
  return entries.some((name) => !name.startsWith('.')) ? null : 'node_modules is missing or empty'
}

function installProblemOf(fs, candidate) {
  const kind = INSTALL_KINDS.find((entry) => entry.lockfiles.some((name) => fs.existsSync(path.join(candidate, name))))
  const problem = kind ? kind.problem(fs, candidate) : null
  return problem ? { problem, command: kind.command } : null
}

export function missingInstallRefusal(dir, fs = { existsSync, readdirSync, readFileSync }) {
  let entries = []
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { /* the lane dir is checked elsewhere */ }
  const candidates = [dir, ...entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && entry.name.toLowerCase() !== 'node_modules').map((entry) => path.join(dir, entry.name)).sort()]
  for (const candidate of candidates) {
    const found = installProblemOf(fs, candidate)
    if (found) return `Refused: dependencies of ${candidate} are not installed (${found.problem}); a lane cannot install them inside its sandbox. Run on the host first: (cd ${shellPath(candidate)} && ${found.command}), or pass --allow-missing-install for a lane that needs no dependencies or must install inside its sandbox.`
  }
  return null
}

function writeEnvLog(dir) {
  const lines = [`CLAUDE_CODE_SESSION_ID=${process.env.CLAUDE_CODE_SESSION_ID ?? ''}`, `SSH_AUTH_SOCK=${process.env.SSH_AUTH_SOCK ? 'present' : 'absent'}`]
  try {
    const result = spawnSync('ssh-add', ['-l'], { timeout: 3000, stdio: 'pipe', encoding: 'utf8' })
    if (result.error) {
      lines.push(`ssh-add -l: unavailable: ${result.error.code === 'ETIMEDOUT' ? 'timeout' : result.error.message}`)
    } else {
      // Count only on success: a failing `ssh-add -l` still prints a sentence ("The agent has no identities.").
      const keys = result.status === 0 ? result.stdout.split('\n').filter((line) => line.trim()).length : 0
      lines.push(`ssh-add -l: exit=${result.status ?? 1} keys=${keys}`)
    }
  } catch (error) {
    lines.push(`ssh-add -l: unavailable: ${error instanceof Error ? error.message : String(error)}`)
  }
  lines.push(`HOME=${process.env.HOME ? 'present' : 'absent'} USER=${process.env.USER ? 'present' : 'absent'}`)
  lines.push(`node=${process.version}`)
  lines.push(`at=${new Date().toISOString()}`)
  try { writeFileSync(path.join(ensureLaneHostDir(dir), 'env.log'), `${lines.join('\n')}\n`) } catch { /* best effort diagnostic */ }
}

function resolveLaunchConfiguration(opts, modules, env) {
  const modelRefusal = modules.laneModelRefusal(opts.model, { env })
  if (modelRefusal) return { refusal: modelRefusal, variant: null }
  if (opts.variant) {
    const unknown = modules.variantRefusal(opts.variant, opts.model)
    if (unknown && (!opts.allowUnknownVariant || !unknown.includes(' is unknown for model '))) return { refusal: unknown, variant: null }
    return { refusal: null, variant: { value: opts.variant, origin: 'override', forced: Boolean(unknown) } }
  }
  if (!opts.role) return { refusal: null, variant: null }
  try {
    return { refusal: null, variant: modules.resolveRoleVariant(opts.role, opts.model, { env }) }
  } catch (error) {
    return { refusal: error instanceof Error ? error.message : String(error), variant: null }
  }
}

function variantWorkerArgs(opts) {
  return [
    ...(opts.role ? ['--role', opts.role] : []),
    ...(opts.variantExplicit && opts.variant ? ['--variant', opts.variant] : []),
    ...(opts.variantForced ? ['--allow-unknown-variant'] : []),
  ]
}

function applyResolvedVariant(opts, variant) {
  opts.variant = variant ? variant.value : null
  opts.variantOrigin = variant ? variant.origin : null
  opts.variantForced = variant ? variant.forced : false
}

function appendVariantLog(log, variant) {
  if (variant) appendFileSync(log, `variant=${variant.value} origin=${variant.origin} forced=${variant.forced}\n`)
}

function appendVariantReport(opts, variant) {
  appendVariantLog(opts.log, variant)
}

export function writeLaneStage(file, stage, { reset = false, runId = null, header = [] } = {}) {
  try {
    mkdirSync(path.dirname(file), { recursive: true })
    const line = `${new Date().toISOString()} stage=${stage}\n`
    if (!reset) { appendFileSync(file, line); return }
    let receiptPrefix = ''
    try {
      const first = readFileSync(file, 'utf8').split(/\r?\n/, 1)[0]
      if (/^LANE_NONCE=/.test(first)) receiptPrefix = `${first}\n`
    } catch { receiptPrefix = '' }
    let initial = receiptPrefix
    if (runId) initial += `LANE_RUN_ID=${runId}\n`
    if (header.length) initial += `${header.join('\n')}\n`
    writeFileSync(file, `${initial}${line}`)
  } catch { /* best effort diagnostic */ }
}

function workerLogIsTerminal(log) {
  try {
    const tail = readLaneLog(log, 'utf8').split(/\r?\n/).filter(Boolean).at(-1) ?? ''
    return /^EXIT=\d+$/.test(tail)
  } catch { return false }
}

// The launcher's own identity when the provider cannot read it: on win32 the spawn-time estimate
// is flagged approximate (sameIdentity allows a bounded skew); elsewhere the start time is unknown.
export function fallbackLauncherIdentity() {
  return process.platform === 'win32'
    ? { argv: process.argv, startTime: PROCESS_STARTED_AT, startTimeApproximate: true, image: windowsImage(process.execPath) }
    : { argv: process.argv, startTime: null }
}

function currentLaneLaunchRefusal(opts, modules, paths, current, inspect) {
  if (!current && existsSync(paths.pointer)) {
    process.stderr.write(`wt-lane: Refused: current lane supervision is unreadable; after verifying no lane process is live, remove ${modules.shellQuote(paths.pointer)} and retry\n`)
    return true
  }
  for (const legacy of modules.legacySupervision(opts.dir)) {
    process.stderr.write(`wt-lane: legacy lane supervision in ${opts.dir} ignored (written by a pre-upgrade launcher; it lives in lane-writable space)\n`)
    const verdict = legacy.record && modules.classifyLane({ ...legacy.record, state: 'running' }, { platform: process.platform, inspect })
    if (!verdict || verdict.worker !== 'gone' || !['gone', 'not-spawned'].includes(verdict.child)) {
      process.stderr.write('wt-lane: Refused: legacy lane supervision may still have a live worker or child\n')
      return true
    }
  }
  if (!current) return false
  const verdict = modules.classifyLane(current, { platform: process.platform, inspect })
  const hardBound = modules.laneHardBoundAt(current)
  if (verdict.status === 'unknown' && hardBound !== null && Date.now() > hardBound) {
    try {
      const dataDir = path.join(modules.resolvePluginDataDir({ env: process.env }).dir, 'lane-supervisor')
      modules.appendSupervisorJournal(dataDir, { event: 'superseded', runId: current.runId, pid: current.childPid, argv: modules.argvSummary(current.childArgv ?? []), worktree: opts.dir, owner: current.owner ?? null, reason: `unknown beyond hard bound ${new Date(hardBound).toISOString()}` })
    } catch {}
    return false
  }
  if (['terminal', 'gone'].includes(verdict.status)) return false
  const token = current.ownerToken ? ` --owner-token ${modules.shellQuote(current.ownerToken)}` : ''
  const control = `node ${modules.shellQuote(path.join(path.dirname(process.argv[1]), 'wt-lane-control.mjs'))} --dir ${modules.shellQuote(opts.dir)} --decision abandon${token}`
  const remedy = ['decision-needed', 'worker-gone-child-alive'].includes(verdict.status)
    ? `abandon with ${control}`
    : verdict.status === 'unknown'
      ? `retry after the recorded hard bound${hardBound === null ? ' can be established from a readable record' : ` at ${new Date(hardBound).toISOString()}`}`
      : `wait until the lane reaches decision-needed, then abandon with ${control}`
  process.stderr.write(`wt-lane: Refused: current lane ${current.runId} is ${verdict.status} (${verdict.reason}); ${remedy}\n`)
  return true
}

export async function spawnAndReportOpencode({ spawnOpencode, onChild, onSpawn, cleanup, writeFailure, log, timeoutMs = OPENCODE_SPAWN_WAIT_MS }) {
  let child
  try {
    child = spawnOpencode()
    onChild(child)
    await awaitChildSpawn(child, { timeoutMs })
    child.on('error', (error) => { child.lateSpawnError = error })
    onSpawn()
    return child
  } catch (error) {
    let reason = `opencode spawn failed: ${error instanceof Error ? error.message : String(error)}`
    try { cleanup() } catch { /* reporting the spawn failure must survive cleanup failure */ }
    try { writeFailure(reason) } catch (recordError) {
      reason += `; supervision record not written: ${recordError instanceof Error ? recordError.message : String(recordError)}`
    }
    appendLaunchFailure(log, reason)
    if (error?.code === 'OPENCODE_SPAWN_TIMEOUT') {
      try { child.kill('SIGKILL') } catch { /* the child may already be gone */ }
    }
    return null
  }
}

function readSupervisionRecord(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null }
}

export function reportWorkerReturnedBeforeSpawn({ dir, runId, log, exitCode }) {
  const reason = exitCode === undefined
    ? "worker's event loop drained before opencode spawned (no exit code)"
    : `worker returned before spawning opencode (exit code ${exitCode})`
  try {
    const stateFile = supervisionPaths(dir, runId).record
    const current = readSupervisionRecord(stateFile)
    if (current && current.state !== 'launching') return
    mkdirSync(path.dirname(stateFile), { recursive: true })
    const temporary = `${stateFile}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(temporary, `${JSON.stringify({ ...current, version: 1, runId, state: 'launch-failed', exit: 1, worktree: dir, reason }, null, 2)}\n`, { mode: 0o600 })
    renameSync(temporary, stateFile)
  } catch {}
  appendLaunchFailure(log, reason)
}

export { launchLane as main }

async function launchLane({ argv = process.argv.slice(2), admissionOptions = {} } = {}) {
  if (argv[0] === '--worker') return invokeLaneMain(argv)
  const parsed = parse(argv)
  if (parsed.help || parsed.error) return invokeLaneMain(argv)
  return withLaneLaunchAdmission((admission) => launchAndObserve(argv, parsed, admission), admissionOptions)
}

async function invokeLaneMain(argv) {
  // The injected argv is an in-process test/API seam; normal CLI launches keep their
  // process argv object. Admission serialises invocations before a synthetic argv is set.
  if (isInvokedDirectly(import.meta.url) && argv.length === process.argv.length - 2 && argv.every((arg, index) => arg === process.argv[index + 2])) return main()
  const previous = process.argv
  process.argv = [previous[0], fileURLToPath(import.meta.url), ...argv]
  try { return await main() } finally { process.argv = previous }
}

async function invokeLaneWithoutReceipt(argv) {
  const stream = process.stdout
  const descriptor = Object.getOwnPropertyDescriptor(stream, 'write')
  const write = stream.write
  stream.write = function (chunk, ...args) {
    if (this === stream && args.length === 0 && typeof chunk === 'string' && /^pid=\d+\nrun=/.test(chunk)) return true
    return Reflect.apply(write, this, [chunk, ...args])
  }
  try { return await invokeLaneMain(argv) } finally {
    if (descriptor) Object.defineProperty(stream, 'write', descriptor)
    else delete stream.write
  }
}

function launchSignalCheckpoint() {
  return new Promise((resolve) => setImmediate(() => setImmediate(resolve)))
}

// In-process seam carrying the pid of the detached worker that main spawns (its only
// spawnWithLaneLogStderr call) out to the admission. It is a module-level wrapper so main's
// own text stays unchanged; admission serialises launchAndObserve, so one observer at a time.
let workerSpawnObserver = null
function spawnWithLaneLogStderr(log, start) {
  const child = spawnWorkerWithLaneLogStderr(log, start)
  workerSpawnObserver?.(child.pid)
  return child
}

async function launchAndObserve(argv, opts, admission) {
  const before = readCurrentSupervision(opts.dir)?.runId
  // Only a record naming the worker THIS invocation spawned is ours: a matching explicit
  // --run-id published by another invocation is never tracked, so it is never stopped.
  let spawnedPid = null
  const readOwnState = () => {
    const state = readCurrentSupervision(opts.dir)
    const id = state?.runId
    if (!spawnedPid || typeof id !== 'string' || id === before) return null
    const owned = opts.runId ? id === opts.runId : id.startsWith(`${process.pid}-`)
    return owned && state.workerPid === spawnedPid ? state : null
  }
  workerSpawnObserver = (pid) => { spawnedPid = pid }
  try {
    const code = await invokeLaneWithoutReceipt(argv)
    const state = readOwnState()
    if (state?.workerPid) admission.trackWorker(state.workerPid, () => admissionWorkerIsCurrent(state))
    await launchSignalCheckpoint()
    if (code !== 0) return code
    if (!state?.workerPid) throw new Error('wt-lane: worker launch returned without a new supervision record')
    await admission.waitUntilVisible(
      () => readOwnState()?.childPid,
      () => ['exited', 'launch-failed'].includes(readOwnState()?.state),
    )
    process.stdout.write(`pid=${state.workerPid}\nrun=${state.runId}\nlog=${opts.log}\n`)
    return code
  } finally {
    workerSpawnObserver = null
    const state = readOwnState()
    if (state?.workerPid) admission.trackWorker(state.workerPid, () => admissionWorkerIsCurrent(state))
  }
}

function admissionWorkerIsCurrent(state) {
  const actual = inspectProcess(state.workerPid, { recordedArgv: state.workerArgv, captureCwd: Boolean(state.workerCwd) })
  // A gone or zombie worker reads as null: never a match, decided here rather than inside sameIdentity.
  if (!actual) return false
  const expected = { pid: state.workerPid, argv: state.workerArgv, startTime: state.workerStartTime,
    startTimeApproximate: state.workerStartTimeApproximate, image: state.workerImage, cwd: state.workerCwd }
  return sameIdentity(expected, actual) && (hostAdapter.platform === 'win32' || actual.groupId === state.workerPid)
}

function resolveWorkerBriefEvidence(opts, hasSpawnedChild) {
  const briefEvidence = parseBriefReceipt(opts.briefReceipt)
  if (!briefEvidence) { process.stderr.write('wt-lane: internal brief receipt is missing or malformed\n'); return { code: 2 } }
  let workerBytes
  try { workerBytes = readFileSync(opts.brief) } catch (error) {
    process.stderr.write(`wt-lane: brief snapshot is unreadable: ${opts.brief} (${error instanceof Error ? error.message : String(error)})\n`)
    return { code: 1 }
  }
  const workerSha256 = createHash('sha256').update(workerBytes).digest('hex')
  if (workerSha256 !== briefEvidence.sha256) {
    process.stderr.write(`wt-lane: Refused: brief snapshot sha256 mismatch for ${opts.brief}; refusing to obey bytes other than those announced by the launcher.\n`)
    return { code: 1 }
  }
  process.once('beforeExit', () => { if (!hasSpawnedChild()) rmSync(opts.brief, { force: true }) })
  return { briefEvidence }
}

function resolveLaunchBriefEvidence(opts) {
  let briefEvidence
  try { briefEvidence = readBriefEvidence(opts.brief, opts.dir, opts.requestedDir) } catch (error) {
    process.stderr.write(`wt-lane: --brief is unreadable: ${opts.brief} (${error instanceof Error ? error.message : String(error)})\n`)
    return { code: 2 }
  }
  const briefRefusal = launchBriefRefusal(briefEvidence, opts)
  if (briefRefusal) { process.stderr.write(`${briefRefusal.message}\n`); return { code: briefRefusal.code } }
  return { briefEvidence }
}

function prepareLaneLaunch() {
  const worker = process.argv[2] === '--worker'
  const opts = parse(process.argv.slice(worker ? 3 : 2))
  if (opts.help) { process.stdout.write(`${usage()}\n`); return 0 }
  if (opts.error) { process.stderr.write(`wt-lane: ${opts.error}\n${usage()}\n`); return 2 }
  let workerSpawnedChild = false
  if (worker && opts.runId && opts.dir) process.once('beforeExit', () => {
    if (workerSpawnedChild) return
    reportWorkerReturnedBeforeSpawn({ dir: opts.dir, runId: opts.runId, log: opts.log, exitCode: process.exitCode })
  })
  const inputs = readLaneLaunchInputs(worker, opts, () => workerSpawnedChild)
  if (typeof inputs === 'number') return inputs
  return { worker, opts, briefEvidence: inputs.briefEvidence, markWorkerSpawned: () => { workerSpawnedChild = true } }
}

function readLaneLaunchInputs(worker, opts, hasSpawnedChild) {
  if (!existsSync(opts.dir) || !statSync(opts.dir).isDirectory()) { process.stderr.write(`wt-lane: --dir is not a directory: ${opts.dir}\n`); return 2 }
  if (!existsSync(opts.brief)) { process.stderr.write(`wt-lane: --brief does not exist: ${opts.brief}\n`); return 2 }
  const evidence = worker ? resolveWorkerBriefEvidence(opts, hasSpawnedChild) : resolveLaunchBriefEvidence(opts)
  if (evidence.code !== undefined) return evidence.code
  const briefEvidence = evidence.briefEvidence
  const install = checkLaneLaunchInstall(worker, opts)
  if (install !== undefined) return install
  return { briefEvidence }
}

function checkLaneLaunchInstall(worker, opts) {
  if (!opts.allowNoGit && !checkGitWorktree(opts.dir)) return 2
  if (!worker && !opts.allowMissingInstall) {
    const refusal = missingInstallRefusal(opts.dir)
    if (refusal) { process.stderr.write(`wt-lane: ${refusal}\n`); return 1 }
  }
}

function prepareHostLane(launch, consentModules) {
  const { worker, opts, briefEvidence } = launch
  if (!installedLauncherCapabilitiesAvailable(consentModules)) {
    process.stderr.write('wt-lane: Refused: the installed workflow-toolbox plugin is too old for this adopted launcher; update the plugin and re-adopt wt-lane.mjs.\n')
    return 1
  }
  ensureLaneHostDir(opts.dir)
  assertLaunchMemory(worker, opts.minAvailableMib, () => consentModules.hostAdapter.readAvailableMemory())
  let releaseLaunchLock = () => {}
  if (!worker) {
    const lock = prepareLaunchLock(opts, briefEvidence, consentModules)
    if (typeof lock === 'number') return lock
    releaseLaunchLock = lock
  }
  return prepareLaneConfiguration(opts, consentModules, releaseLaunchLock)
}

function prepareLaunchLock(opts, briefEvidence, consentModules) {
  const runId = opts.runId ?? `${process.pid}-${Date.now()}`
  opts.runId = runId
  const paths = consentModules.supervisionPaths(opts.dir, runId)
  const launchLock = path.join(paths.dir, 'launch.lock')
  const recoveryLock = path.join(paths.dir, 'launch.lock.recovery')
  mkdirSync(paths.dir, { recursive: true })
  writeLaneStage(opts.log, 'inspect-launcher-start', { reset: true, runId, header: briefEvidenceLines(briefEvidence, true, opts.noGateSectionReason) })
  const launcherInspect = (pid, options = {}) => inspectLauncherProcess(consentModules.inspectProcess, pid, { ...options, platform: process.platform })
  const identity = launcherInspect(process.pid, { recordedArgv: process.argv }) ?? fallbackLauncherIdentity()
  writeLaneStage(opts.log, 'inspect-launcher-done')
  const lockOwner = { version: 1, runId, pid: process.pid, argv: identity.argv, startTime: identity.startTime, ...(process.platform === 'win32' ? { startTimeApproximate: identity.startTimeApproximate ?? false, image: identity.image ?? null } : {}), createdAt: new Date().toISOString() }
  const lockStatus = (lockPath) => launchLockStatus(lockPath, launcherInspect, consentModules)
  const refusal = (lockPath, status) => {
    const activity = lockPath === recoveryLock ? 'another lane launch is recovering an abandoned launch lock' : 'another lane launch is in progress'
    const condition = launchRecoveryCondition(status.reason)
    process.stderr.write(`wt-lane: Refused: ${activity}: ${lockPath} (${status.reason}); the next launch recovers this path once ${condition}\n`)
  }
  if (!acquireLaunchLock({ launchLock, recoveryLock, lockOwner, lockStatus, refusal, consentModules, runId, opts })) return 1
  writeLaneStage(opts.log, 'launch-lock-acquired')
  let released = false
  const releaseLaunchLock = () => {
    if (released) return
    released = true
    removeOwnedLock(launchLock, lockOwner)
  }
  process.once('exit', releaseLaunchLock)
  writeLaneStage(opts.log, 'current-supervision-start')
  const current = consentModules.readCurrentSupervision(opts.dir)
  writeLaneStage(opts.log, 'current-supervision-done')
  if (currentLaneLaunchRefusal(opts, consentModules, paths, current, launcherInspect)) return 1
  return releaseLaunchLock
}

function launchLockStatus(lockPath, launcherInspect, consentModules) {
  let owner = null
  try { owner = JSON.parse(readFileSync(path.join(lockPath, 'owner.json'), 'utf8')) } catch {}
  let age
  try { age = Date.now() - statSync(lockPath).mtimeMs } catch (error) { if (error?.code === 'ENOENT') return { retry: true }; throw error }
  if (!owner || !Number.isSafeInteger(owner.pid) || owner.pid <= 0) return age > LAUNCH_LOCK_MAX_AGE_MS
    ? { stale: true, owner, reason: `owner record is unreadable after ${LAUNCH_LOCK_MAX_AGE_MS}ms` }
    : { stale: false, owner, reason: 'owner record is not ready' }
  return liveLaunchLockStatus(owner, age, launcherInspect, consentModules)
}

function liveLaunchLockStatus(owner, age, launcherInspect, consentModules) {
  const liveness = hostAdapter.readProcessLiveness(owner.pid)
  if (liveness.status === 'gone') return { stale: true, owner, reason: 'owner process is gone' }
  if (liveness.status === 'unknown') return { stale: false, owner, reason: 'owner process liveness is unknown' }
  const actual = launcherInspect(owner.pid, { recordedArgv: owner.argv })
  if (actual && !consentModules.sameIdentity(owner, actual)) return { stale: true, owner, reason: 'owner pid was reused' }
  if (actual && consentModules.sameIdentity(owner, actual)) return { stale: false, owner, reason: 'owner process is still running' }
  return age > LAUNCH_LOCK_MAX_AGE_MS
    ? { stale: true, owner, reason: `owner process identity is unreadable after ${LAUNCH_LOCK_MAX_AGE_MS}ms` }
    : { stale: false, owner, reason: 'owner process identity is not ready' }
}

function removeOwnedLock(lockPath, owner) {
  let current = null
  try { current = JSON.parse(readFileSync(path.join(lockPath, 'owner.json'), 'utf8')) } catch {}
  if (current?.runId === owner.runId && current.pid === owner.pid && current.startTime === owner.startTime) rmSync(lockPath, { recursive: true, force: true })
}

function acquireLaunchLock(context) {
  const { launchLock, recoveryLock, lockOwner, lockStatus, refusal } = context
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      mkdirSync(launchLock)
      writeFileSync(path.join(launchLock, 'owner.json'), `${JSON.stringify(lockOwner, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
      return true
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      const status = lockStatus(launchLock)
      if (status.retry) continue
      if (!status.stale) { refusal(launchLock, status); return false }
      if (recoverLaunchLock(context, status) === false) return false
    }
  }
  process.stderr.write(`wt-lane: Refused: ${launchLock} or ${recoveryLock} changed ownership repeatedly; they clear when the competing launch or recovery finishes\n`)
  return false
}

function takeLaunchRecoveryLock({ recoveryLock, lockOwner, lockStatus, refusal }) {
  try {
    mkdirSync(recoveryLock)
    writeFileSync(path.join(recoveryLock, 'owner.json'), `${JSON.stringify(lockOwner, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
    return true
  } catch (recoveryError) {
    if (recoveryError?.code === 'EEXIST') {
      const recoveryStatus = lockStatus(recoveryLock)
      if (recoveryStatus.retry) return null
      if (!recoveryStatus.stale) { refusal(recoveryLock, recoveryStatus); return false }
      const abandonedRecovery = `${recoveryLock}.stale.${process.pid}.${Date.now()}`
      try { renameSync(recoveryLock, abandonedRecovery) } catch (renameError) {
        if (renameError?.code === 'ENOENT') return null
        throw renameError
      }
      rmSync(abandonedRecovery, { recursive: true, force: true })
      return null
    }
    removeOwnedLock(recoveryLock, lockOwner)
    throw recoveryError
  }
}

function recoverLaunchLock(context, status) {
  const { launchLock, recoveryLock, lockOwner, lockStatus, refusal, consentModules, runId, opts } = context
  const taken = takeLaunchRecoveryLock(context)
  if (taken !== true) return taken
  const confirmed = lockStatus(launchLock)
  if (confirmed.retry || !confirmed.stale) {
    removeOwnedLock(recoveryLock, lockOwner)
    if (confirmed.retry) return null
    refusal(launchLock, confirmed)
    return false
  }
  const quarantine = `${launchLock}.stale.${process.pid}.${Date.now()}`
  try { renameSync(launchLock, quarantine) } catch { removeOwnedLock(recoveryLock, lockOwner); return null }
  rmSync(quarantine, { recursive: true, force: true })
  journalLaunchLockRecovery(consentModules, runId, status, opts)
  removeOwnedLock(recoveryLock, lockOwner)
  return null
}

function journalLaunchLockRecovery(consentModules, runId, status, opts) {
  try {
    const dataDir = path.join(consentModules.resolvePluginDataDir({ env: process.env }).dir, 'lane-supervisor')
    consentModules.appendSupervisorJournal(dataDir, { event: 'launch-lock-recovered', runId, pid: status.owner?.pid ?? null, argv: consentModules.argvSummary(status.owner?.argv ?? []), worktree: opts.dir, owner: null, reason: status.reason })
  } catch {}
}

function prepareLaneConfiguration(opts, consentModules, releaseLaunchLock) {
  writeLaneStage(opts.log, 'consent-check-start')
  const launchConfiguration = resolveLaunchConfiguration(opts, consentModules, process.env)
  if (launchConfiguration.refusal) { process.stderr.write(`${launchConfiguration.refusal}\n`); return 1 }
  const variant = launchConfiguration.variant
  applyResolvedVariant(opts, variant)
  const consent = consentModules.evaluateConsentGate(
    { tool_input: { command: 'opencode run' }, cwd: opts.dir },
    { resolveConsentImpl: consentModules.resolveConsent },
  )
  if (!consent.silent) { process.stderr.write(`${consent.message}\n`); return 1 }
  writeLaneStage(opts.log, 'consent-check-done')
  const skills = prepareLaneSkills(opts, consentModules)
  if (typeof skills === 'number') return skills
  return prepareLaneDiscovery(opts, consentModules, skills, variant, releaseLaunchLock)
}

function prepareLaneSkills(opts, consentModules) {
  const allowlist = consentModules.resolveLaneSkillAllowlist({ env: process.env })
  if (allowlist.refusals.length) {
    process.stderr.write(`wt-lane: Refused: ${allowlist.refusals.map(({ reason }) => reason).join('; ')}; refusing to launch.\n`)
    return 1
  }
  let allowedSkills
  try {
    allowedSkills = consentModules.materialiseAllowedSkills({ names: allowlist.allowed, laneDir: opts.dir, env: process.env })
  } catch (error) {
    process.stderr.write(`wt-lane: Refused: skill materialisation failed (${error instanceof Error ? error.message : String(error)}); refusing to launch.\n`)
    return 1
  }
  if (allowedSkills.failures.length) {
    process.stderr.write(`wt-lane: Refused: ${allowedSkills.failures.map(({ name, reason, detail }) => `${name}: ${reason} (${detail})`).join('; ')}; refusing to launch.\n`)
    return 1
  }

  writeLaneStage(opts.log, 'skill-fence-start')
  const fence = consentModules.verifyOpencodeSkillFence('opencode', { platform: process.platform })
  if (!fence.ok) { process.stderr.write(`${consentModules.opencodeSkillFenceRefusal(fence.reason)}\n`); return 1 }
  if (allowlist.allowed.length && !fence.allowOk) {
    process.stderr.write(`${consentModules.opencodeSkillFenceRefusal(`the allow-list half failed for ${fence.mechanism}: ${fence.allowReason ?? 'the materialised skill was not visible'}`)}\n`)
    return 1
  }
  writeLaneStage(opts.log, 'skill-fence-done')
  return { allowlist, allowedSkills, fence }
}

function prepareLaneDiscovery(opts, consentModules, skills, variant, releaseLaunchLock) {
  const { allowlist, allowedSkills, fence } = skills
  // Resolved (and refused when absent) by the loaded plugin runtime; see suiteLockCli in lib/host/lane-sandbox.mjs.
  const suiteLockCli = consentModules.suiteLockCli
  // Resolve before filtering: gates without a broker (sandbox off, macOS, Windows) use the same host-selected
  // level, including the routine P2 default. Brokered gates still take their level only from the host broker.
  const childEnv = laneWorkerEnv(consentModules.opencodeChildEnv(process.env, opts.model), laneSuiteLockPriority({ priority: opts.lockPriority ?? undefined }))
  childEnv.WT_SUITE_LOCK_CMD = suiteLockCli
  if (allowlist.allowed.length) childEnv.OPENCODE_CONFIG = allowedSkills.configPath
  const opencodeBinary = fence.binary ?? 'opencode'
  writeLaneStage(opts.log, 'effective-discovery-start')
  // Names the launcher sets itself: the child environment allow-list passes them, never inherits them.
  // The effective host-selected priority is explicitly owned, so it survives the child's env filter; so does the
  // pnpm dependency-verification choice, in either spelling.
  const ownedNames = ['OPENCODE_CONFIG', 'WT_SUITE_LOCK_CMD', 'WT_SUITE_LOCK_PRIORITY', ...PNPM_VERIFY_DEPS_SPELLINGS]
  // Inside the Linux lane sandbox the lock DIRECTORY is bound read-write by the sandbox itself. The
  // CLI that WT_SUITE_LOCK_CMD runs reads beyond bin/ at import (lib/artifact-server.mjs reads
  // .claude-plugin/plugin.json), so the whole plugin root it ships in is bound read-only here.
  const suiteLockSandboxPaths = { readable: [path.dirname(path.dirname(suiteLockCli))] }
  const discovery = consentModules.verifyEffectiveOpencodeSkillDiscovery(opencodeBinary, { cwd: opts.dir, env: childEnv, platform: process.platform, extraNames: ownedNames, model: opts.model })
  if (!discovery.ok) {
    process.stderr.write(`${consentModules.effectiveSkillDiscoveryRefusal(discovery)}\n`)
    return 1
  }
  writeLaneStage(opts.log, 'effective-discovery-done')

  return { variant, childEnv, opencodeBinary, ownedNames, suiteLockSandboxPaths, releaseLaunchLock }
}

function launchLaneWorker(launch, configuration, consentModules) {
  const { opts, briefEvidence } = launch
  const { variant, releaseLaunchLock } = configuration
  mkdirSync(ensureLaneHostDir(opts.dir), { recursive: true })
  const runId = opts.runId
  const paths = consentModules.supervisionPaths(opts.dir, runId)
  const briefSnapshotDir = path.join(ensureLaneHostDir(opts.dir), 'brief-snapshots')
  const briefSnapshot = path.join(briefSnapshotDir, `${runId}.md`)
  try {
    mkdirSync(briefSnapshotDir, { recursive: true, mode: 0o700 })
    chmodSync(briefSnapshotDir, 0o700)
    writeFileSync(briefSnapshot, briefEvidence.bytes, { flag: 'wx', mode: 0o400 })
    const briefReceipt = Buffer.from(JSON.stringify({ path: briefEvidence.path, age: briefEvidence.age, heading: briefEvidence.heading, sha256: briefEvidence.sha256 }), 'utf8').toString('base64url')
    const workerArgs = [process.argv[1], '--worker', '--dir', opts.dir, '--model', opts.model, '--brief', briefSnapshot, '--brief-receipt', briefReceipt, '--timeout', String(opts.timeout), '--decision-grace', String(opts.decisionGrace), '--max-extensions', String(opts.maxExtensions), '--idle-window', String(opts.idleWindow), '--idle-timeout', String(opts.idleTimeout), '--min-available-mib', String(opts.minAvailableMib), '--owner', opts.owner, '--run-id', runId, ...(opts.ownerToken ? ['--owner-token', opts.ownerToken] : []), ...(opts.briefCleanupDir ? ['--brief-cleanup-dir', opts.briefCleanupDir] : []), '--log', opts.log, '--priority', opts.priority, ...laneLockPriorityArgs(opts.lockPriority), ...variantWorkerArgs(opts), ...(opts.allowNoGit ? ['--allow-no-git'] : [])]
    appendVariantLog(opts.log, variant)
    process.stdout.write(`${briefEvidenceLines(briefEvidence).join('\n')}\n`)
    writeLaneStage(opts.log, 'worker-spawn-start')
    return spawnDetachedLaneWorker(opts, consentModules, paths, runId, briefSnapshot, workerArgs)
  } finally { releaseLaunchLock() }
}

function spawnDetachedLaneWorker(opts, consentModules, paths, runId, briefSnapshot, workerArgs) {
  const spawnedAt = Date.now()
  // The worker's stderr goes to the host-owned lane log: a worker that refuses or throws before
  // its first stage would otherwise vanish with the launcher already reporting success.
  const child = spawnWithLaneLogStderr(opts.log, (stdio) => spawn(process.execPath, workerArgs, { detached: true, stdio, env: laneWorkerEnv(process.env, opts.lockPriority, opts.launcherAgentId) }))
  writeLaneStage(opts.log, 'worker-identity-capture-start')
  const captured = consentModules.inspectStartedProcess(consentModules.inspectProcess, child.pid, { expectedCommand: process.execPath, expectedArgv: child.spawnargs, spawnedAt })
  if (process.platform === 'win32' && !captured.identity) {
    const reason = captureTimeoutReason(captured)
    writeLaneStage(opts.log, `worker-identity-capture-timeout ${reason}`)
    child.kill('SIGTERM')
    rmSync(briefSnapshot, { force: true })
    process.stderr.write(`wt-lane: ${reason}\n`)
    return 1
  }
  writeLaneStage(opts.log, 'worker-identity-capture-done')
  return publishDetachedLaneWorker(opts, consentModules, paths, runId, briefSnapshot, child, captured)
}

function launchingWorkerPlatformIdentity(identity) {
  return { ...(process.platform === 'win32' ? { workerStartTimeApproximate: identity?.startTimeApproximate ?? false, workerImage: identity?.image ?? null } : {}), ...(process.platform === 'darwin' ? { workerCwd: identity?.cwd ?? null } : {}) }
}

function launchingWorkerIdentity(child, identity, captured) {
  return { workerPid: child.pid, workerArgv: identity?.argv ?? null, workerStartTime: identity?.startTime ?? null, ...launchingWorkerPlatformIdentity(identity), ...(captured.unavailable ? { workerIdentity: captured.unavailable } : {}) }
}

function publishDetachedLaneWorker(opts, consentModules, paths, runId, briefSnapshot, child, captured) {
  const identity = captured.identity
  const timeoutAt = new Date(Date.now() + opts.timeout * 1000).toISOString()
  try {
    writeFileSync(paths.record, `${JSON.stringify({ version: 1, runId, state: 'launching', owner: opts.owner, ownerSessionId: process.env.CLAUDE_CODE_SESSION_ID ?? null, launcherAgentId: opts.launcherAgentId, ownerToken: opts.ownerToken, ...launchingWorkerIdentity(child, identity, captured), childPid: null, childArgv: null, childStartTime: null, ...(process.platform === 'darwin' ? { childCwd: null } : {}), worktree: opts.dir, timeoutAt, timeoutSeconds: opts.timeout, decisionGraceSeconds: opts.decisionGrace, decisionTransitionBoundMs: DECISION_TRANSITION_BOUND_MS, maxExtensions: opts.maxExtensions, extensionCount: 0 }, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
  } catch (error) {
    child.kill('SIGTERM')
    rmSync(briefSnapshot, { force: true })
    if (error?.code === 'EEXIST') { process.stderr.write(`wt-lane: Refused: supervision record ${paths.record} already exists\n`); return 1 }
    throw error
  }
  if (!consentModules.claimCurrentSupervision(paths, runId)) {
    child.kill('SIGTERM')
    rmSync(briefSnapshot, { force: true })
    process.stderr.write('wt-lane: Refused: another lane launch owns the current supervision pointer\n')
    return 1
  }
  child.unref()
  writeFileSync(path.join(ensureLaneHostDir(opts.dir), 'pid'), `${child.pid}\n`)
  process.stdout.write(`pid=${child.pid}\nrun=${runId}\nlog=${opts.log}\n`)
  return 0
}

function prepareWorkerSession(launch, configuration, consentModules) {
  const { opts } = launch
  const { childEnv, opencodeBinary, ownedNames, suiteLockSandboxPaths } = configuration
  const runId = opts.runId ?? `${process.pid}-${Date.now()}`
  const statePaths = consentModules.supervisionPaths(opts.dir, runId)
  mkdirSync(path.dirname(opts.log), { recursive: true })
  writeEnvLog(opts.dir)
  writeLaneStage(opts.log, 'worker-log-open-start')
  const fd = openSync(opts.log, 'a')
  let terminateWorker = null
  let pendingTermination = null
  process.on('SIGTERM', () => { if (terminateWorker) terminateWorker(143); else pendingTermination = 143 })
  process.on('SIGINT', () => { if (terminateWorker) terminateWorker(130); else pendingTermination = 130 })
  // The canonical snapshot is host-only. A short-lived, read-only bind exposes the exact bytes
  // to bwrap without exposing the host-state directory (which must never become a sandbox bind).
  const { directory: transientBriefDir, file: readableBrief } = makeReadableLaneBrief(opts.brief, opts.dir)
  const args = ['run', `Read and execute the complete brief at ${readableBrief}.`, '--auto', '--dir', opts.dir, '--model', opts.model, ...(opts.variant ? ['--variant', opts.variant] : [])]
  // OpenCode honours this runtime flag by skipping ~/.claude/skills and project .claude/skills,
  // preserving its own and .agents skills while fencing the harness's single-writer memory skills.
  let earlyChildClose = null
  // A first line BEFORE the spawn and the identity capture: a launcher that is alive but still
  // waiting on capture must never read as `<no output>` to a bounded caller (Windows runs 19–20).
  const progress = `wt-lane: starting ${opencodeBinary} in ${opts.dir}`
  process.stdout.write(`${progress}\n`)
  appendFileSync(fd, `${new Date().toISOString()} stage=opencode-spawn-start ${progress}\n`)
  writeLaneStage(opts.log, applyLanePriority(opts.priority))
  const childSpawnedAt = Date.now()
  const modelObservation = workerModelObservation(fd, (code, line) => sessionStop(code, line))
  let sessionStop = (code, line) => { pendingTermination = { code, line } }
  const spawnOptions = {
    spawnOpencode: () => consentModules.spawnOpencode(spawn, opencodeBinary, args, { cwd: opts.dir, env: childEnv, modelObservation, usageReceipt: `${opts.log}.usage.json`, stdio: ['ignore', fd, fd], sandboxPaths: { ...suiteLockSandboxPaths, readable: [...suiteLockSandboxPaths.readable, transientBriefDir] } }, process.platform, ownedNames),
    onChild: (child) => child.once('close', (code, signal) => { earlyChildClose = [code, signal] }),
    onSpawn: () => launch.markWorkerSpawned(),
    cleanup: () => { modelObservation.end(); removeReadableLaneBrief(transientBriefDir) },
    writeFailure: (reason) => consentModules.writeJsonAtomic(statePaths.record, { ...readSupervisionRecord(statePaths.record), version: 1, runId, state: 'launch-failed', exit: 1, worktree: opts.dir, reason }),
    log: opts.log,
  }
  return { runId, statePaths, fd, transientBriefDir, args, childSpawnedAt, spawnOptions, endObservation: modelObservation.end, earlyChildClose: () => earlyChildClose, pendingTermination: () => pendingTermination, installTermination: (callback) => { terminateWorker = callback }, installModelStop: (callback) => { sessionStop = callback } }
}

function workerModelObservation(fd, onStop) {
  return createModelObservation({ appendLine: (line) => appendLaneReceipt(fd, line), onStop })
}

function superviseLaneWorker(launch, configuration, consentModules, session, child) {
  const { opts } = launch
  const { statePaths, fd } = session
  const stateFile = statePaths.record
  const decisionFile = statePaths.decision
  const dataDir = path.join(consentModules.resolvePluginDataDir({ env: process.env }).dir, 'lane-supervisor')
  const journal = (event) => { try { consentModules.appendSupervisorJournal(dataDir, event) } catch { /* supervision must remain bounded when its audit sink is unavailable */ } }
  const appendWorkerStage = (stage) => {
    if (workerLogIsTerminal(opts.log)) return
    appendFileSync(fd, `${new Date().toISOString()} stage=${stage}\n`)
  }
  const captures = captureWorkerProcesses(opts, configuration, consentModules, session, child, appendWorkerStage)
  if (typeof captures === 'number') return captures
  const state = initialiseWorkerState(opts, consentModules, session, child, captures, { stateFile, decisionFile }, journal)
  const lifecycle = createWorkerLifecycle(launch, consentModules, session, child, state, decisionFile, journal)
  wireWorkerChildClose({ launch, configuration }, consentModules, session, child, state, lifecycle, journal)
  return 0
}

function captureWorkerProcesses(opts, configuration, consentModules, session, child, appendWorkerStage) {
  const { opencodeBinary } = configuration
  const { childSpawnedAt } = session
  // Sandboxed or not is a launch fact: a reader of the log or the record can always tell which.
  appendWorkerStage(`sandbox ${child.laneSandbox?.line ?? 'lane sandbox: unknown'}`)
  appendWorkerStage('child-identity-capture-start')
  const childCapture = consentModules.inspectStartedProcess(consentModules.inspectProcess, child.pid, { expectedCommand: child.spawnfile ?? opencodeBinary, expectedArgv: child.spawnargs, spawnedAt: childSpawnedAt })
  if (PLATFORM === 'win32' && !childCapture.identity) {
    return failWorkerProcessCapture(opts, consentModules, session, child, appendWorkerStage, childCapture, 'child')
  }
  appendWorkerStage('child-identity-capture-done')
  appendWorkerStage('worker-identity-capture-start')
  const workerCapture = consentModules.inspectStartedProcess(consentModules.inspectProcess, process.pid, { expectedCommand: process.execPath, expectedArgv: process.argv, spawnedAt: PROCESS_STARTED_AT })
  if (PLATFORM === 'win32' && !workerCapture.identity) {
    return failWorkerProcessCapture(opts, consentModules, session, child, appendWorkerStage, workerCapture, 'worker')
  }
  appendWorkerStage('worker-identity-capture-done')
  const childIdentity = childCapture.identity
  const workerIdentity = workerCapture.identity
  return { childCapture, workerCapture, childIdentity, workerIdentity }
}

function failWorkerProcessCapture(opts, consentModules, session, child, appendWorkerStage, capture, label) {
  const { statePaths, runId, transientBriefDir, fd } = session
  const reason = captureTimeoutReason(capture)
  appendWorkerStage(`${label}-identity-capture-timeout ${reason}`)
  consentModules.writeJsonAtomic(statePaths.record, { ...readSupervisionRecord(statePaths.record), version: 1, runId, state: 'launch-failed', exit: 1, worktree: opts.dir, reason })
  terminateWindowsTree(child.pid)
  removeReadableLaneBrief(transientBriefDir)
  rmSync(opts.brief, { force: true })
  appendFileSync(fd, 'EXIT=1\n')
  process.stderr.write(`wt-lane: ${reason}\n`)
  return 1
}

function runningWorkerPlatformIdentity(workerIdentity) {
  return { ...(PLATFORM === 'win32' ? { workerStartTimeApproximate: workerIdentity?.startTimeApproximate ?? false, workerImage: workerIdentity?.image ?? null } : {}), ...(PLATFORM === 'darwin' ? { workerCwd: workerIdentity?.cwd ?? null } : {}) }
}

function runningWorkerIdentity(workerIdentity, workerCapture) {
  return { workerPid: process.pid, workerArgv: workerIdentity?.argv ?? null, workerStartTime: workerIdentity?.startTime ?? null, ...runningWorkerPlatformIdentity(workerIdentity), ...(workerCapture.unavailable ? { workerIdentity: workerCapture.unavailable } : {}) }
}

function runningChildPlatformIdentity(childIdentity) {
  return { ...(PLATFORM === 'win32' ? { childStartTimeApproximate: childIdentity?.startTimeApproximate ?? false, childImage: childIdentity?.image ?? null } : {}), ...(PLATFORM === 'darwin' ? { childCwd: childIdentity?.cwd ?? null } : {}) }
}

function runningChildIdentity(child, childIdentity, childCapture) {
  return { childPid: child.pid, childArgv: childIdentity?.argv ?? null, childStartTime: childIdentity?.startTime ?? null, ...runningChildPlatformIdentity(childIdentity), ...(childCapture.unavailable ? { childIdentity: childCapture.unavailable } : {}) }
}

function initialiseWorkerState(opts, consentModules, session, child, captures, { stateFile, decisionFile }, journal) {
  const { runId, fd, statePaths, args } = session
  const { workerIdentity, workerCapture, childIdentity, childCapture } = captures
  const baseState = { version: 1, runId, state: 'running', owner: opts.owner, ownerSessionId: process.env.CLAUDE_CODE_SESSION_ID ?? null, launcherAgentId: opts.launcherAgentId, ownerToken: opts.ownerToken, ...runningWorkerIdentity(workerIdentity, workerCapture), ...runningChildIdentity(child, childIdentity, childCapture), worktree: opts.dir, log: opts.log, sandbox: child.laneSandbox?.line ?? null, launchedAt: new Date().toISOString(), timeoutSeconds: opts.timeout, decisionGraceSeconds: opts.decisionGrace, decisionTransitionBoundMs: DECISION_TRANSITION_BOUND_MS, maxExtensions: opts.maxExtensions, extensionCount: 0, defaultDecision: 'extend' }
  const state = createLaneWorkerState(baseState, stateFile, (file, value) => consentModules.writeJsonAtomic(file, value))
  const { writeState } = state
  rmSync(decisionFile, { force: true })
  const firstTimeoutAt = new Date(Date.now() + opts.timeout * 1000).toISOString()
  writeState({ timeoutAt: firstTimeoutAt, decisionTransitionDueAt: new Date(Date.parse(firstTimeoutAt) + DECISION_TRANSITION_BOUND_MS).toISOString(), unattendedMaxSeconds: unattendedMaxSeconds(opts), idleWindowSeconds: opts.idleWindow, idleTimeoutSeconds: opts.idleTimeout, extensions: [] })
  appendLaneReceipt(fd, laneBoundLine(opts, state.current().unattendedMaxSeconds))
  consentModules.writeJsonAtomic(statePaths.pointer, { version: 1, runId })
  journal({ event: 'launched', pid: child.pid, argv: consentModules.argvSummary(['opencode', ...args]), worktree: opts.dir, owner: opts.owner })
  return { baseState, ...state, firstTimeoutAt }
}

function createWorkerLifecycle(launch, consentModules, session, child, state, decisionFile, journal) {
  const { opts, briefEvidence } = launch
  const { runId, transientBriefDir, args, fd } = session
  const { baseState, firstTimeoutAt, writeState } = state
  let deadline = null
  const clearDeadline = () => deadline?.clear()
  const completion = createWorkerFinish(opts)
  const { finish } = completion
  const endGroup = createWorkerEndGroup(clearDeadline, finish, consentModules, state, child, journal)
  const terminateWorker = (code) => {
    clearDeadline(); cleanupBrief()
    let ownerDecision = false
    ownerDecision = ['terminating', 'abandoned'].includes(state.current().state) && state.current().decisionSource === 'owner'
    endGroup(code, { terminal: ownerDecision ? null : { state: 'abandoned', decision: 'abandon', decisionSource: 'signal', decidedAt: new Date().toISOString() } })
  }
  session.installTermination(terminateWorker)
  const cleanupBrief = () => {
    session.endObservation?.()
    removeReadableLaneBrief(transientBriefDir)
    if (opts.briefReceipt) rmSync(opts.brief, { force: true })
    if (opts.briefCleanupDir && briefEvidence.path.startsWith(`${opts.briefCleanupDir}${path.sep}`)) rmSync(opts.briefCleanupDir, { recursive: true, force: true })
  }
  const modelStop = (code, line) => {
    clearDeadline(); cleanupBrief()
    endGroup(code, { receiptLines: [line], terminal: { state: 'abandoned', decision: 'abandon', decisionSource: 'all-429', reason: 'all-model-calls-429', decidedAt: new Date().toISOString() } })
  }
  session.installModelStop(modelStop)
  const pending = session.pendingTermination()
  if (pending?.line) modelStop(pending.code, pending.line)
  else if (pending !== null) terminateWorker(pending)
  else deadline = createLaneDeadline({ opts, runId, child, args, childPid: child.pid, launchedAtMs: Date.parse(baseState.launchedAt), firstTimeoutAt, transitionBoundMs: DECISION_TRANSITION_BOUND_MS, decisionFile, modules: consentModules, current: state.current, writeState, journal, cleanupBrief, endGroup, appendLine: (line) => !completion.isFinished() && appendLaneReceipt(fd, line) })
  return { clearDeadline, cleanupBrief, finish, endGroup }
}

function createWorkerFinish(opts) {
  let finished = false
  const finish = (code, receiptLines = []) => {
    if (finished) return
    finished = true
    // Provider stdout is display-only; always publish the worker's own verdict.
    const receipt = receiptLines.length ? `${receiptLines.join('\n')}\n` : ''
    try { appendFileSync(opts.log, `${receipt}EXIT=${code}\n`) } catch { /* best effort after a log write failure */ }
  }
  return { finish, isFinished: () => finished }
}

function createWorkerEndGroup(clearDeadline, finish, consentModules, state, child, journal) {
  // Ending the lane, from either the timeout or an external signal, ends the whole process group:
  // the worker is the group leader (detached) and opencode lives in that group, so a signal sent to
  // the worker's pid alone used to kill the launcher and leave the lane running, invisible.
  const endGroup = (code, { writeReceipt = true, receiptLines = [], terminal = null } = {}) => {
    clearDeadline()
    if (writeReceipt) finish(code, receiptLines)
    process.removeAllListeners('SIGTERM'); process.removeAllListeners('SIGINT')
    process.on('SIGTERM', () => {}); process.on('SIGINT', () => {})
    consentModules.terminateLane(state.current(), { graceMs: GRACE_MS, journal, source: 'worker', ownedChild: child, ...(terminal ? { markTerminal: (stage) => state.writeState(stage === 'terminal' ? { ...terminal, exit: code } : { ...terminal, state: 'terminating' }) } : {}) })
  }
  return endGroup
}

function wireWorkerChildClose({ launch, configuration }, consentModules, session, child, state, lifecycle, journal) {
  const { opts } = launch
  const { variant } = configuration
  const { childSpawnedAt, args } = session
  const { clearDeadline, cleanupBrief, finish, endGroup } = lifecycle
  const { writeState } = state
  child.on('error', () => { clearDeadline(); cleanupBrief(); finish(1) })
  let closeHandled = false
  const onChildClose = (code, signal) => {
    if (closeHandled) return
    closeHandled = true
    clearDeadline()
    const killedBy = signal ? identifySignalCause(child.pid, signal, { startedAt: childSpawnedAt }) : null
    const exit = signal ? signalExit(signal) : (code ?? 1)
    appendVariantReport(opts, variant)
    try {
      const current = state.current()
      if (['terminating', 'abandoned'].includes(current.state)) return
    } catch {}
    // Signal the group before either terminal publication lets the next phase proceed.
    // endGroup installs no-op handlers before signalling our own process group.
    endGroup(exit, { writeReceipt: false })
    writeState({ state: 'exited', exit, ...(killedBy ? { killedBy } : {}), exitedAt: new Date().toISOString() })
    journal({ event: 'exited', pid: child.pid, argv: consentModules.argvSummary(['opencode', ...args]), worktree: opts.dir, owner: opts.owner, reason: killedBy ? `${killedBy.cause} ${signal}` : `exit ${exit}` })
    cleanupBrief()
    finish(exit, killedBy ? killedByLines(killedBy) : [])
  }
  child.on('close', onChildClose)
  if (session.earlyChildClose()) onChildClose(...session.earlyChildClose())
  else if (child.exitCode !== null || child.signalCode !== null) onChildClose(child.exitCode, child.signalCode)
  return 0
}

async function main() {
  const launch = prepareLaneLaunch()
  if (typeof launch === 'number') return launch
  let consentModules
  try { consentModules = await loadConsentModules() } catch (error) {
    process.stderr.write(`wt-lane: Refused: ${error instanceof Error ? error.message : String(error)}; refusing to launch.\n`)
    return 1
  }
  const configuration = prepareHostLane(launch, consentModules)
  if (typeof configuration === 'number') return configuration
  if (!launch.worker) return launchLaneWorker(launch, configuration, consentModules)
  const session = prepareWorkerSession(launch, configuration, consentModules)
  const child = await spawnAndReportOpencode(session.spawnOptions)
  if (!child) return 1
  return superviseLaneWorker(launch, configuration, consentModules, session, child)
}

async function integrationMain() {
  const { integrateLane, parseIntegrateArgs } = await loadIntegrationModule()
  const options = parseIntegrateArgs(process.argv.slice(3))
  if (options.help) { process.stdout.write(`${usage()}\n`); return 0 }
  if (options.error) { process.stderr.write(`wt-lane: ${options.error}\n${usage()}\n`); return 2 }
  return integrateLane(options)
}

if (isInvokedDirectly(import.meta.url)) {
  const entrypoint = process.argv[2] === 'integrate' ? integrationMain : launchLane
  entrypoint().then((code) => { process.exitCode = code }).catch((error) => { process.stderr.write(`wt-lane: ${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1 })
}
