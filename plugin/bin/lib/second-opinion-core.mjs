import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { resolveConsent, resolveConfigDir } from './lane-consent-check-core.mjs'
import { resolveAgentSdkRequire } from './sdk-resolution.mjs'
import { originalSecondOpinionRepo, secondOpinionPrompt } from './second-opinion-prompt.mjs'
import { announceUnsandboxedLane, LaneSandboxRefusal, resolveLaneSandbox } from './host/lane-sandbox.mjs'
import { requestNamedPaths, requestDirectoryNote, requestPathRefusal, unreadEscape } from './host/second-opinion-request-paths.mjs'
import { classifyProviderRefusal, createModelTracker, modelWarnings } from './model-fallback-core.mjs'
import { quoteRemedyWord } from './remedy-quote.mjs'
import { resolveWorkflowToolboxOption } from './plugin-options.mjs'

const CODEX_OUTPUT_LIMIT_BYTES = 64 * 1024 * 1024
const CODEX_ANSWER_QUIET_MS = 2_000
// The Claude fallback always runs Opus at xhigh; the caller's --effort drives only the Astra route.
const OPUS_EFFORT = 'xhigh'
export { requestNamedPaths }
function signalExitCode(reason) {
  if (reason === 'SIGHUP') return 129
  if (reason === 'SIGINT') return 130
  if (reason === 'SIGQUIT') return 131
  if (reason === 'SIGTERM') return 143
  return null
}
function appendLine(out, line) {
  appendFileSync(out, `${String(line).replace(/\r?\n/g, ' ').trim()}\n`)
}
// Every refusal has the same shape: the whole output is the REFUSED line, then its EXIT marker.
function refuse(out, message, code) {
  writeFileSync(out, `REFUSED: ${message}\n`)
  appendLine(out, `EXIT=${code}`)
  return code
}

function appendOutput(out, text) {
  if (!text) return
  appendFileSync(out, text.endsWith('\n') ? text : `${text}\n`)
}

function codexCompanion(env) {
  const cache = path.join(resolveConfigDir(env), 'plugins', 'cache', 'openai-codex', 'codex')
  let versions
  try {
    versions = readdirSync(cache, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
  } catch {
    return null
  }
  for (const version of versions) {
    const candidate = path.join(cache, version, 'scripts', 'codex-companion.mjs')
    if (existsSync(candidate)) return candidate
  }
  return null
}

// The companion's plugin version root (`<version>/scripts/codex-companion.mjs`), read-only in the sandbox.
function companionRoot(companion) {
  const scripts = path.dirname(companion)
  return path.basename(scripts) === 'scripts' ? path.dirname(scripts) : scripts
}

// A refusal before the companion starts: release the plan and the ownership record. No companion or
// broker ever ran, so ownership's broker diagnostics describe nothing and are not reported.
function refuseBeforeLaunch(sandbox, ownership, removeListeners) {
  sandbox.dispose?.()
  ownership.stop()
  removeListeners()
}

function codexLifecycle(ownership, signal) {
  const state = { ownership, signal }
  state.stopEverything = (reason = null) => {
    if (reason) { return ownership.stop() }
    return []
  }
  const onAbort = () => state.stopEverything(signal?.reason)
  const onExit = () => { state.stopEverything() }
  process.once('exit', onExit)
  signal?.addEventListener('abort', onAbort, { once: true })
  state.onAbort = onAbort
  state.removeListeners = () => {
    process.removeListener('exit', onExit)
    signal?.removeEventListener('abort', onAbort)
  }
  state.directoryNote = null
  return state
}

function codexHome(ownership, env) {
  return ownership.env.HOME ?? env.HOME ?? ''
}

function codexRequestPaths(state, namedPaths, cwd, env) {
  const { sandbox, ownership, removeListeners } = state
  if (typeof sandbox.unreadable !== 'function') {
    refuseBeforeLaunch(sandbox, ownership, removeListeners)
    return Promise.resolve({ status: 2, stdout: '', stderr: 'REFUSED: sandbox plan cannot check request paths.\n', cleanup: [], sandbox: sandbox.line })
  }
  const unseen = sandbox.unreadable(namedPaths, { env: ownership.env, exempt: unreadEscape(env.WT_SECOND_OPINION_UNREAD, codexHome(ownership, env)) })
  // Only files refuse; an unreadable named directory is reported and the review runs.
  const missing = unseen.filter((item) => typeof item === 'string' || !item.directory)
  state.directoryNote = requestDirectoryNote(unseen.filter((item) => typeof item !== 'string' && item.directory).map((item) => item.path), codexHome(ownership, env), env)
  if (missing.length) {
    refuseBeforeLaunch(sandbox, ownership, removeListeners)
    return Promise.resolve({ status: 2, stdout: '', stderr: requestPathRefusal(missing, cwd, codexHome(ownership, env), env), cleanup: [], sandbox: sandbox.line })
  }
  return null
}

function codexSandboxPaths(state, namedPaths, cwd, env) {
  const { sandbox, ownership, removeListeners } = state
  if (sandbox.kind !== 'none' && (sandbox.kind !== 'bwrap' || sandbox.gitHistoryHidden !== true)) {
    refuseBeforeLaunch(sandbox, ownership, removeListeners)
    return Promise.resolve({ status: 2, stdout: '', stderr: 'REFUSED: sandbox plan cannot withhold repository git history.\n', cleanup: [], sandbox: sandbox.line })
  }
  if (sandbox.kind === 'bwrap') return codexRequestPaths(state, namedPaths, cwd, env)
  return null
}

function launchCodex(state, { companion, companionArgs, cwd, namedPaths, env, adapter, resolveSandbox }) {
  const { ownership } = state
  // second-opinion only reads the repository: it is bound read-only (H5).
  state.sandbox = resolveSandbox({ profile: 'codex', bin: process.execPath, args: companionArgs, cwd, env: ownership.env, paths: { readable: [companionRoot(companion)] }, platform: adapter.platform, readonlyCwd: true, hideGitHistory: true })
  const { sandbox } = state
  announceUnsandboxedLane(sandbox)
  const refusal = codexSandboxPaths(state, namedPaths, cwd, env)
  if (refusal) return refusal
  // Inside the sandbox's PID namespace the broker records a namespace pid; ownership must find it as
  // a host descendant of the sandbox instead of trusting that number.
  if (sandbox.kind === 'bwrap') ownership.brokerInChildPidNamespace?.()
  const [command, commandArgs] = sandbox.wrap(process.execPath, companionArgs)
  state.child = spawn(command, commandArgs, {
    cwd,
    env: ownership.env,
    detached: adapter.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  return null
}

function codexLaunchError(state, error) {
  const { sandbox, ownership } = state
  state.removeListeners()
  sandbox?.dispose?.()
  ownership.stop()
  // A path-check refusal happens before the companion starts, so no broker diagnostic applies.
  if (sandbox?.kind === 'bwrap' && error instanceof LaneSandboxRefusal) {
    return Promise.resolve({ status: 1, stdout: '', stderr: `REFUSED: ${error.message}\n`, cleanup: [], sandbox: sandbox.line })
  }
  throw error
}

function stopCodex(state, reason = null) {
  if (state.cleanup) return state.cleanup
  if (reason) state.interrupted ??= reason
  clearInterval(state.captureTimer)
  clearTimeout(state.answerTimer)
  state.captureBroker()
  if (state.companionAlive) state.child.kill('SIGTERM')
  state.cleanup = state.ownership.stop()
  // The refreshed codex token is written back to the shared ~/.codex by the sandbox (host
  // perimeter) only if it changed; the shared file stayed read-only during the run (H3).
  state.sandbox.writeBackAuth?.()
  state.sandbox.dispose?.()
  return state.cleanup
}

function collectCodexOutput(state, stream, chunk, maxOutputBytes) {
  if (state.overflow || state.finished) return
  state.outputBytes += chunk.length
  if (state.outputBytes > maxOutputBytes) {
    state.overflow = true
    state.chunks.stdout.length = 0
    state.chunks.stderr.length = 0
    state.stopEverything()
    return
  }
  state.chunks[stream].push(chunk)
  if (stream === 'stderr') collectCodexProgress(state, chunk)
  else {
    state.answerQuiet = false
    clearTimeout(state.answerTimer)
    state.answerTimer = setTimeout(() => {
      state.answerQuiet = true
      state.completeIfQuiet()
    }, CODEX_ANSWER_QUIET_MS)
  }
  state.completeIfQuiet()
}

function collectCodexProgress(state, chunk) {
  const lines = `${state.progressTail ?? ''}${chunk.toString()}`.split('\n')
  state.progressTail = lines.pop()
  for (const line of lines) {
    if (line === '[codex] Turn completed.') state.turnCompleted = true
  }
}

function codexAnswerResult(state, code) {
  const stdout = Buffer.concat(state.chunks.stdout).toString()
  let stderr = Buffer.concat(state.chunks.stderr).toString()
  const complete = state.turnCompleted && stdout.trim() && code === 0
  if (!complete) {
    const reason = code === 0 ? 'provider terminal event or non-empty answer missing.' : 'companion did not close successfully.'
    stderr += `${stderr && !stderr.endsWith('\n') ? '\n' : ''}INCOMPLETE: ${reason}\n`
  }
  return { status: complete ? 0 : code || 1, stdout, stderr, cleanup: state.cleanup }
}

function codexQuietCompletion(state, finish) {
  state.completeIfQuiet = () => {
    if (state.finished || !state.companionAlive || !state.turnCompleted || !state.answerQuiet) return
    const stdout = Buffer.concat(state.chunks.stdout).toString()
    if (!stdout.trim() || !stdout.endsWith('\n')) return
    state.stopEverything()
    finish(codexAnswerResult(state, 0))
  }
}

function codexOverflowResult(state, maxOutputBytes) {
  return { status: 1, stdout: '', stderr: `REFUSED: Codex companion output exceeded ${maxOutputBytes} bytes.\n`, cleanup: state.cleanup }
}

function codexCompletion(state, maxOutputBytes) {
  return new Promise((resolve) => {
    const finish = (result) => {
      if (state.finished) return
      state.finished = true
      clearInterval(state.captureTimer)
      clearTimeout(state.answerTimer)
      state.removeListeners()
      resolve({ ...result, interrupted: state.interrupted, sandbox: state.sandbox.line, notes: state.directoryNote ? [state.directoryNote] : [] })
    }
    codexQuietCompletion(state, finish)
    state.child.once('error', (error) => {
      state.stopEverything()
      finish(state.overflow
        ? codexOverflowResult(state, maxOutputBytes)
        : { status: 1, stdout: Buffer.concat(state.chunks.stdout).toString(), stderr: `${Buffer.concat(state.chunks.stderr).toString()}${error.message}\n`, cleanup: state.cleanup })
    })
    state.child.once('close', (code) => {
      state.companionAlive = false
      state.stopEverything()
      finish(state.overflow
        ? codexOverflowResult(state, maxOutputBytes)
        : codexAnswerResult(state, code ?? 1))
    })
  })
}

function superviseCodex(state, maxOutputBytes) {
  const { child, ownership, signal } = state
  Object.assign(state, { chunks: { stdout: [], stderr: [] }, outputBytes: 0, overflow: false, cleanup: null, companionAlive: true, interrupted: null })
  state.captureBroker = () => {
    if (state.companionAlive && child.pid) ownership.capture(child.pid)
  }
  state.captureBroker()
  state.captureTimer = setInterval(state.captureBroker, 25)
  state.captureTimer.unref()
  child.once('exit', () => {
    state.companionAlive = false
    clearInterval(state.captureTimer)
  })
  state.stopEverything = (reason = null) => stopCodex(state, reason)
  child.stdout.on('data', (chunk) => collectCodexOutput(state, 'stdout', chunk, maxOutputBytes))
  child.stderr.on('data', (chunk) => collectCodexOutput(state, 'stderr', chunk, maxOutputBytes))
  if (signal?.aborted) state.onAbort()
  return codexCompletion(state, maxOutputBytes)
}

function runCodex({ companion, cwd, effort, request, namedPaths = [], env, signal, adapter, maxOutputBytes = CODEX_OUTPUT_LIMIT_BYTES, resolveSandbox = resolveLaneSandbox }) {
  if (signal?.aborted) return Promise.resolve({ status: 1, stdout: '', stderr: 'Codex companion launch aborted before spawn.\n', cleanup: [], interrupted: signal.reason })
  const ownership = adapter.createCodexBrokerOwnership(env)
  const companionArgs = [companion, 'task', '--fresh', '--model', resolveWorkflowToolboxOption('second_opinion_model', { env }).value, '--effort', effort, request]
  const state = codexLifecycle(ownership, signal)
  try {
    const refusal = launchCodex(state, { companion, companionArgs, cwd, namedPaths, env, adapter, resolveSandbox })
    if (refusal) return refusal
  } catch (error) {
    return codexLaunchError(state, error)
  }
  return superviseCodex(state, maxOutputBytes)
}

export function listProcessTable(adapter, options) {
  try {
    return options === undefined ? adapter.readProcessSnapshot() : adapter.readProcessSnapshot(options)
  } catch {}
  return { supported: false, processes: [], reason: 'process discovery unavailable on this platform' }
}

export function listProcessRelationships(adapter) {
  try { return adapter.readProcessRelationships() } catch {
    return { status: 'unavailable', processes: [], reason: 'process relationship discovery unavailable on this platform' }
  }
}

export function listBrokers(adapter, table = listProcessTable(adapter)) {
  if (!table.supported) return { supported: false, pids: [], reason: 'broker cleanup unavailable on this platform' }
  return { supported: true, pids: table.processes.filter((process) => /openai-codex[\\/]codex.*scripts[\\/]app-server-broker/i.test(process.command)).map((process) => process.pid) }
}

function resolveSdkQuery(repo, env) {
  const require = resolveAgentSdkRequire({ projectDir: repo, env })
  return require('@anthropic-ai/claude-agent-sdk').query
}

function sdkRemedy(error) {
  const message = error instanceof Error ? error.message : String(error)
  const remedy = /run:\s*(.+)$/i.exec(message)?.[1]
  return remedy ? `run: ${remedy}` : `install @anthropic-ai/claude-agent-sdk (${message})`
}

export const createSecondOpinionDependencies = (adapter, options = {}) => ({
  resolveCodexCompanion: codexCompanion,
  runCodex: (runOptions) => runCodex({ ...runOptions, adapter, maxOutputBytes: options.maxOutputBytes, ...(options.resolveSandbox ? { resolveSandbox: options.resolveSandbox } : {}) }),
  resolveSdkQuery,
})

function secondOpinionRequest(options) {
  return options.requestText ?? readFileSync(options.request, 'utf8')
}

function refuseUnconsentedAstra(options, consent) {
  return refuse(options.out, consent.outcome === 'unknown'
    ? 'Astra requires active GPT lane consent, and the consent setting could not be read; check executor_lane_consent in the plugin settings of this profile and project.'
    : 'Astra requires active GPT lane consent.', 1)
}

// A second opinion exists to escape the session's own model-family biases, so `auto` never
// picks a Claude model: without a consented external lane, the second opinion is the user.
// Only an explicit `--route opus` runs the Claude consult.
function refuseUnconsentedAuto(options, consent) {
  // The remedy names the level that refused: `wt-lane-consent --on` writes only the account
  // setting, so a project that narrows consent needs its own `--project <repo> --on`.
  const accountOff = consent.account.state !== 'true'
  const projectNarrows = consent.project.state === 'not_true'
  const reasons = []
  const remedies = []
  if (consent.outcome === 'unknown') {
    reasons.push('the consent setting could not be read (check executor_lane_consent in the plugin settings of this profile and project)')
  } else {
    if (accountOff) {
      reasons.push('GPT lane consent is off for this account')
      remedies.push('wt-lane-consent --on')
    }
    if (projectNarrows) {
      reasons.push('this project narrows GPT lane consent')
      remedies.push(`wt-lane-consent --project ${quoteRemedyWord(originalSecondOpinionRepo(options))} --on`)
    }
  }
  return refuse(options.out, `no consented external lane is available for an independent second opinion; ${reasons.join(', and ')}. `
    + 'A same-family consult cannot counter this session\'s own biases, so ask the user for the second opinion instead.'
    + (remedies.length ? ` To route it to GPT-6 Astra, run: ${remedies.join(' && ')}` : ''), 1)
}

function appendAstraResult(options, result) {
  if (result.sandbox) appendLine(options.out, result.sandbox)
  // Each note on its own line right under the sandbox line, before the answer.
  for (const note of result.notes ?? []) appendLine(options.out, note)
  appendOutput(options.out, result.stdout)
  appendOutput(options.out, result.stderr)
  for (const line of result.cleanup ?? []) appendLine(options.out, line)
}

function finishAstraOpinion(options, result) {
  const code = signalExitCode(result.interrupted) ?? result.status
  if (classifyProviderRefusal(`${result.stdout ?? ''}\n${result.stderr ?? ''}`)) appendLine(options.out, 'OUTCOME=refused-by-classifier provider=openai category=cyber')
  appendLine(options.out, `EXIT=${code}`)
  return code
}

async function runAstraOpinion(options, dependencies, env, request) {
  const companion = dependencies.resolveCodexCompanion(env)
  if (!companion) {
    return refuse(options.out, 'GPT lane consent is active, but the Codex companion runtime is not installed; install the openai-codex plugin.', 1)
  }

  writeFileSync(options.out, 'ROUTE=gpt-astra\n')
  let result
  try {
    result = await dependencies.runCodex({
      companion,
      cwd: options.repo,
      effort: options.effort,
      request: secondOpinionPrompt(options, request, 'astra'),
      namedPaths: requestNamedPaths(request, env.HOME ?? ''),
      env,
      signal: options.signal,
    })
    appendAstraResult(options, result)
  } catch (error) {
    result = { status: 1 }
    appendLine(options.out, error instanceof Error ? error.message : String(error))
  }

  return finishAstraOpinion(options, result)
}

function opusStream(query, options, request, env) {
  return query({
    prompt: secondOpinionPrompt(options, request, 'opus'),
    options: {
      model: resolveWorkflowToolboxOption('second_opinion_claude_model', { env }).value,
      effort: OPUS_EFFORT,
      cwd: options.repo,
      tools: ['Read', 'Glob', 'Grep'],
      settingSources: [],
      permissionMode: 'default',
      abortController: options.abortController,
      canUseTool: async (toolName) => ['Read', 'Glob', 'Grep'].includes(toolName)
        ? { behavior: 'allow' }
        : { behavior: 'deny', message: 'second-opinion is read-only' },
      env,
    },
  })
}

function finishOpusOpinion(options, modelTracker, answer, failed) {
  if (!answer.trim()) {
    failed = true
    answer = 'Claude Opus returned no answer.'
  }
  appendOutput(options.out, answer)
  const observation = modelTracker.result()
  if (observation.notices.length) appendLine(options.out, `OUTCOME=classifier-notice provider=anthropic ${modelWarnings(observation, { name: 'second-opinion' }).join(' ')}`)
  else for (const warning of modelWarnings(observation, { name: 'second-opinion' })) appendLine(options.out, warning)
  const code = signalExitCode(options.signal?.aborted ? options.signal.reason : null) ?? (failed ? 1 : 0)
  appendLine(options.out, `EXIT=${code}`)
  return code
}

async function runOpusOpinion(options, dependencies, env, request) {
  writeFileSync(options.out, 'ROUTE=claude-opus\n')

  let query
  try {
    query = dependencies.resolveSdkQuery(originalSecondOpinionRepo(options), env)
  } catch (error) {
    appendLine(options.out, `REFUSED: Claude Agent SDK unavailable; ${sdkRemedy(error)}`)
    appendLine(options.out, 'EXIT=1')
    return 1
  }

  let answer = ''
  let failed = false
  const modelTracker = createModelTracker(resolveWorkflowToolboxOption('second_opinion_claude_model', { env }).value, env)
  try {
    const stream = opusStream(query, options, request, env)
    for await (const message of stream) {
      modelTracker.observe(message)
      if (message.type === 'result') {
        if (message.is_error) failed = true
        if (typeof message.result === 'string') answer = message.result
      }
    }
  } catch (error) {
    failed = true
    answer = error instanceof Error ? error.message : String(error)
  }
  return finishOpusOpinion(options, modelTracker, answer, failed)
}

export async function runSecondOpinion(options, dependencies, env = process.env) {
  const request = secondOpinionRequest(options)
  const consent = resolveConsent(originalSecondOpinionRepo(options), env)
  const route = options.route ?? 'auto'

  // The CLI validates the value; a direct caller gets the same refusal rather than a silent Opus run.
  if (!['auto', 'astra', 'opus'].includes(route)) {
    return refuse(options.out, `unknown route ${JSON.stringify(route)}; use auto, astra, or opus.`, 2)
  }
  if (route === 'astra' && consent.outcome !== 'true') {
    return refuseUnconsentedAstra(options, consent)
  }
  if (route === 'auto' && consent.outcome !== 'true') return refuseUnconsentedAuto(options, consent)
  if (route === 'astra' || route === 'auto') return runAstraOpinion(options, dependencies, env, request)
  return runOpusOpinion(options, dependencies, env, request)
}
