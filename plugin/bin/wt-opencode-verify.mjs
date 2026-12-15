#!/usr/bin/env node
// One stable command for the verifier bridge. The agent supplies a task file or stdin; this
// process owns its cwd-local copy, the external invocation, retry, and cleanup.
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { laneTextFromOutput } from './wt-verifier-cli-guard-hook.mjs'
import { isInvokedDirectly } from './lib/host/entry-guard.mjs'
import { effectiveSkillDiscoveryRefusal, opencodeChildEnv, opencodeSkillFenceRefusal, spawnOpencode, verifyEffectiveOpencodeSkillDiscovery, verifyOpencodeSkillFence } from './lib/opencode-skill-fence.mjs'
import { providerCredentialNames } from './lib/external-model-env.mjs'
import { resolvedBinary } from './lib/resolved-binary.mjs'
import { freezeOpencodeSnapshot, opencodeAdmission, OpencodeAdmissionRefusal, opencodeSnapshot, requireUnchangedRequest, resolveOpencodeAdmission } from './lib/opencode-admission.mjs'
import { canonicalOpencodeDirectory, requestDigest } from './lib/host/opencode-request-files.mjs'
import { absoluteSnapshotSpelling, snapshotEnvironment, watchSnapshotProcess } from './lib/host/admission-snapshot.mjs'
import { resolveWorkflowToolboxOption } from './lib/plugin-options.mjs'
import { COMPONENT_MODEL_DEFAULTS } from './lib/executor-defaults.mjs'

export const DEFAULT_MODEL = COMPONENT_MODEL_DEFAULTS.opencode_verify_model
export const DEFAULT_TIMEOUT_SEC = 570
const MESSAGE = 'Follow the instructions in the attached file and output ONLY what it asks for (e.g. the verdict JSON). Do not add commentary.'

function usage() {
  return [
    'wt-opencode-verify — run one verifier task through opencode.',
    '',
    'Usage:',
    '  wt-opencode-verify.mjs --dir <workdir> --id <unique-id> [-m <model>] [--fallback-model <model>] [--variant <name>] (--task-file <path> | --stdin)',
    '',
    'Copies the task into the workdir, runs the read-only plan agent with closed stdin, and retries once on a rate limit.',
    'WT_OPENCODE_VERIFY_ADMISSION optionally names an absolute ES module path: default admit({ repo, request, env })',
    'returns null to admit or a non-empty refusal string. repo is the execution snapshot; request is its absolute task copy.',
    'Content-free availability/skill preflights run first; admitted request bytes are hash-checked before each task run and retry.',
    'WT_OPENCODE_VERIFY_ADMISSION_TIMEOUT_MS is a positive integer up to 2147483647; default 10000 ms.',
    'Import, admission and clean worker exit share that deadline, including synchronous loops. Policies are trusted code, not sandboxed.',
    'Policy stdout/stderr, including direct descriptor writes, are discarded; send diagnostics to a file.',
    'Processes a policy detaches are not stopped.',
    'Hook/configuration failures refuse closed: OPENCODE_REFUSED: <one-line reason>, exit 3, no task spawn; the task copy is cleaned.',
    'Env defined (including empty) wins; otherwise profile plugin option opencode_verify_admission is used.',
    'Invalid/unreadable settings or conflicting/non-string options refuse. Neither source present preserves normal execution.',
    'Admission scans a private snapshot with rewritten task paths and no .git at any level; external symlinks and special files refuse.',
    'Only absolute repo paths are rewritten on component boundaries; relative paths stay relative to the snapshot cwd.',
    'Inputs are read-only before admission; runtime scratch is separate. Windows directories remain writable; same-user chmod is possible.',
    'Normal terminal paths clean up the snapshot; SIGKILL can leave temporary state. Copying is outside the admission deadline.',
    'An unused timeout override is ignored.',
    'Exits: 0 = answer, 1 = unavailable/external-directory denial, 2 = usage/setup error; task failure exits propagate (timeout 124).',
    'Exit 3 with OPENCODE_REFUSED is an admission refusal.',
  ].join('\n')
}

export function parseArgs(argv, env = process.env) {
  const options = { dir: null, taskFile: null, stdin: false, id: null, model: null, fallbackModel: null, variant: null }
  readVerifierArgs(argv, options)
  options.model = resolveWorkflowToolboxOption('opencode_verify_model', { env, explicit: options.model }).value
  if (!options.dir || !options.id || (options.stdin === (options.taskFile !== null))) {
    throw new Error('usage: wt-opencode-verify.mjs --dir <workdir> --id <unique-id> [-m <model>] [--fallback-model <model>] [--variant <name>] (--task-file <path> | --stdin)')
  }
  return options
}

function readVerifierArgs(argv, options) {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--stdin') options.stdin = true
    else if (['--dir', '--task-file', '--id', '-m', '--model', '--fallback-model', '--variant'].includes(arg)) {
      setVerifierArgument(options, arg, argv[++i])
    }
    else throw new Error(`unknown argument: ${arg}`)
  }
}

function setVerifierArgument(options, arg, value) {
  const key = { '--dir': 'dir', '--task-file': 'taskFile', '--id': 'id', '-m': 'model', '--model': 'model', '--fallback-model': 'fallbackModel', '--variant': 'variant' }[arg]
  options[key] = value ?? (key === 'model' ? options.model : null)
}

export function buildRunArgs({ model, dir, taskFile, variant }) {
  const args = ['run', MESSAGE, '--agent', 'plan', '--model', model]
  if (variant) args.push('--variant', variant)
  // These must be explicit: the verifier must neither inherit a directory nor block on a prompt.
  args.push('--dir', dir, '--format', 'json', '-f', taskFile)
  return args
}

function resolveBinary() {
  const fromPath = resolvedBinary('opencode', process.env, {
    accessSyncFn: fs.accessSync,
    constants: fs.constants,
    platform: process.platform,
    realpathSyncFn: fs.realpathSync,
    statSyncFn: fs.statSync,
    pathApi: process.platform === 'win32' ? path.win32 : path,
  })
  if (fromPath !== null) return fromPath
  for (const candidate of [path.join(os.homedir(), '.opencode/bin/opencode'), path.join(os.homedir(), '.local/bin/opencode'), '/usr/local/bin/opencode', '/opt/homebrew/bin/opencode']) {
    try { fs.accessSync(candidate, fs.constants.X_OK); return candidate } catch { /* try next */ }
  }
  return null
}

function runOnce(spawnFn, bin, args, timeoutSec = DEFAULT_TIMEOUT_SEC, env = process.env, cwd, { extraNames = [], signal } = {}) {
  return new Promise((resolve) => {
    const child = spawnOpencode(spawnFn, bin, args, { stdio: ['ignore', 'pipe', 'pipe'], env, cwd }, process.platform, extraNames)
    watchSnapshotProcess(child, signal)
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL') }, timeoutSec * 1000)
    child.stdout.on('data', (data) => { stdout += data })
    child.stderr.on('data', (data) => { stderr += data })
    child.once('error', (error) => { clearTimeout(timer); resolve({ stdout, stderr: `${stderr}${error}`, code: 1, timedOut: false }) })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      resolve({ stdout, stderr, code: timedOut || signal === 'SIGKILL' ? 124 : (code ?? 1), timedOut })
    })
  })
}

function rateLimited(result) {
  return /429|rate[ _-]?limit|rate_limit_exceeded|too many requests|resource_exhausted/i.test(`${result.stdout}\n${result.stderr}`)
}

function externalDirectoryDenial(result) {
  return `${result.stdout}\n${result.stderr}`.match(/[^\n]*external_directory[^\n]*/i)?.[0].trim() ?? null
}

function verifierDependencies(options, { spawnFn = spawn, binary = resolveBinary(), providerAuthenticated = (bin, childEnv, extraNames) => spawnOpencode(spawnSync, bin, ['providers', 'list'], { cwd: options.dir, encoding: 'utf8', timeout: 30000, env: childEnv }, process.platform, extraNames).status === 0, skillFenceVerifier = verifyOpencodeSkillFence, skillDiscoveryVerifier = verifyEffectiveOpencodeSkillDiscovery, readStdin = () => fs.readFileSync(0, 'utf8'), timeoutSec = DEFAULT_TIMEOUT_SEC, env = process.env } = {}) {
  return { spawnFn, binary, providerAuthenticated, skillFenceVerifier, skillDiscoveryVerifier, readStdin, timeoutSec, env }
}

function verifierPreflight(options, { binary, providerAuthenticated, skillFenceVerifier, skillDiscoveryVerifier, env }) {
  if (!binary) return { code: 1, output: 'OPENCODE_UNAVAILABLE: opencode binary not found on PATH or known install locations' }
  const fence = skillFenceVerifier(binary, { env, platform: process.platform })
  if (!fence.ok) return { code: 1, output: opencodeSkillFenceRefusal(fence.reason) }
  const credentialNames = providerCredentialNames(options.model)
  const childEnv = opencodeChildEnv(env, credentialNames)
  const discovery = skillDiscoveryVerifier(binary, { cwd: options.dir, env: childEnv, platform: process.platform, extraNames: credentialNames })
  if (!discovery.ok) return { code: 1, output: effectiveSkillDiscoveryRefusal(discovery, 'wt-opencode-verify') }
  if (!providerAuthenticated(binary, childEnv, credentialNames)) {
    return { code: 1, output: 'OPENCODE_UNAVAILABLE: no opencode provider authenticated (providers list failed)' }
  }
  return { childEnv, credentialNames }
}

function verifierResult(result) {
  const denial = externalDirectoryDenial(result)
  if (result.code === 0 && denial) return { code: 1, output: `OPENCODE_EXTERNAL_DIRECTORY: ${denial}` }
  if (result.code === 0) return { code: 0, output: laneTextFromOutput(result.stdout) ?? result.stdout }
  return { code: result.code, output: result.stderr || result.stdout || `opencode exited ${result.code}` }
}

function cleanupTaskCopy(taskFile) {
  try { fs.rmSync(taskFile, { force: true }) } catch (error) {
    process.stderr.write(`wt-opencode-verify: cleanup warning: ${error instanceof Error ? error.message : String(error)}\n`)
  }
}

function verifierTaskPath(options) {
  const id = options.admission ? String(options.id).replace(/[^A-Za-z0-9_.-]/g, '_') : options.id
  return path.join(path.resolve(options.dir), `.oc-verify-${id}-${process.pid}.md`)
}

async function runVerifierTask(options, resolved, preflight, task) {
  const { spawnFn, binary, timeoutSec, env } = resolved
  const { credentialNames } = preflight
  const childEnv = snapshotEnvironment(options.snapshot, preflight.childEnv)
  const taskFile = verifierTaskPath(options)
  fs.writeFileSync(taskFile, task, 'utf8')
  try {
    const sha256 = requestDigest(taskFile)
    freezeOpencodeSnapshot(options.snapshot)
    const refusal = await opencodeAdmission({ repo: options.dir, request: taskFile, signal: options.signal }, env, 'WT_OPENCODE_VERIFY_ADMISSION', options.admission)
    if (refusal !== null) return { code: 3, output: `${new OpencodeAdmissionRefusal(refusal).message}\n` }
    requireUnchangedRequest(taskFile, sha256, 'WT_OPENCODE_VERIFY_ADMISSION', options.admission, options.signal)
    let result = await runOnce(spawnFn, binary, buildRunArgs({ ...options, taskFile }), timeoutSec, childEnv, options.dir, { extraNames: credentialNames, signal: options.signal })
    if (result.code !== 0 && rateLimited(result)) {
      const model = resolveWorkflowToolboxOption('opencode_verify_fallback_model', { env, explicit: options.fallbackModel }).value
      const fallbackCredentialNames = providerCredentialNames(model)
      const fallbackEnv = opencodeChildEnv(snapshotEnvironment(options.snapshot, env), fallbackCredentialNames)
      requireUnchangedRequest(taskFile, sha256, 'WT_OPENCODE_VERIFY_ADMISSION', options.admission, options.signal)
      result = await runOnce(spawnFn, binary, buildRunArgs({ ...options, model, taskFile }), timeoutSec, fallbackEnv, options.dir, { extraNames: fallbackCredentialNames, signal: options.signal })
    }
    return verifierResult(result)
  } catch (error) {
    if (error instanceof OpencodeAdmissionRefusal) return { code: 3, output: `${error.message}\n` }
    throw error
  } finally {
    if (!options.snapshot) cleanupTaskCopy(taskFile)
  }
}

function prepareVerifier(options, dependencies, dirInput) {
  const env = dependencies?.env ?? process.env
  const admission = resolveOpencodeAdmission('WT_OPENCODE_VERIFY_ADMISSION', env)
  const dir = options.dir = canonicalOpencodeDirectory(dirInput, admission)
  const resolved = verifierDependencies(options, dependencies)
  return { admission, dir, resolved, preflight: verifierPreflight(options, resolved) }
}

function executionVerifierOptions(options, dir, admission, snapshot) {
  return { ...options, originalRepo: dir, dir: snapshot?.repo ?? dir, admission, snapshot, signal: snapshot?.signal }
}

export async function runVerifier(options, dependencies = undefined) {
  let snapshot
  try {
    const cloned = { ...options }
    const dirSpelling = options.dir
    const { admission, dir, resolved, preflight } = prepareVerifier(cloned, dependencies, dirSpelling)
    options = cloned
    if (preflight.code) return preflight
    const { readStdin } = resolved
    const task = options.stdin ? readStdin() : fs.readFileSync(options.taskFile, 'utf8')
    if (admission) snapshot = opencodeSnapshot(dir, [absoluteSnapshotSpelling(dirSpelling)], 'WT_OPENCODE_VERIFY_ADMISSION')
    return await runVerifierTask(executionVerifierOptions(options, dir, admission, snapshot), resolved, preflight, snapshot ? snapshot.rewrite(task) : task)
  } catch (error) {
    if (error instanceof OpencodeAdmissionRefusal) return { code: 3, output: `${error.message}\n` }
    throw error
  } finally {
    snapshot?.dispose()
  }
}

async function main() {
  try {
    if (process.argv.length === 3 && (process.argv[2] === '--help' || process.argv[2] === '-h')) {
      process.stdout.write(`${usage()}\n`)
      return
    }
    const result = await runVerifier(parseArgs(process.argv.slice(2)))
    process.stdout.write(result.output)
    process.exitCode = result.code
  } catch (error) {
    process.stderr.write(`OPENCODE_ERROR: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 2
  }
}

if (isInvokedDirectly(import.meta.url)) void main()
