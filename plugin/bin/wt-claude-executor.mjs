#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { executorBrief, executorCanUseTool, parseExecutorArgs } from './lib/claude-executor-core.mjs'
import { claudeExecutorEnv, executorSandboxCredentials } from './lib/claude-executor-env.mjs'
import { ensureLaneHostDir } from './lib/host/lane-host-dir.mjs'
import { usageDirectory } from './lib/host/opencode-session-store.mjs'
import { resolveRoleVariant, variantRefusal } from './lib/lane-model-allowlist.mjs'
import { assertClaudeExecutorModel, assertHarnessAlias } from './lib/pilot-model-config.mjs'
import { createModelTracker, modelWarnings } from './lib/model-fallback-core.mjs'
import { appendWarnings } from './lib/host/model-fallback-files.mjs'
import { resolveAgentSdk, resolvedAgentSdkCodePaths } from './lib/sdk-resolution.mjs'
import { assertSdkRoleReceipt, composeSdkRoleQueryOptions, isPreInitNotice, prepareSdkRole, withRepositoryInstructions } from './lib/sdk-role-profile.mjs'

const usage = () => 'Usage: node wt-claude-executor.mjs --dir <worktree> --model <alias> --brief <file> --role <tdd|critic|review|refutation> [--variant <name>] [--knowledge-base-index <path>] [--log <path>] [--timeout 5400]'

function finish(log, code) {
  try {
    const tail = readFileSync(log, 'utf8').split(/\r?\n/).filter(Boolean).at(-1) ?? ''
    if (/^EXIT=\d+$/.test(tail)) return
  } catch {}
  appendFileSync(log, `EXIT=${code}\n`)
}

function executorRepositoryPrompt(options, launch) {
  return withRepositoryInstructions(options.dir, launch.prompt, { commit: options.repoCommit ?? undefined })
}

async function worker(options) {
  mkdirSync(path.dirname(options.log), { recursive: true })
  const launch = executorBrief(options)
  const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const resolution = resolveAgentSdk({ sdkEntry: options.sdkPath, ownToolkitManifest: null, projectDir: null, npmRoot: null, writableRoots: [options.dir] })
  const sdkRole = prepareSdkRole(options.role, { worktree: options.dir, env: process.env, pluginRoot, loadedCodePaths: resolvedAgentSdkCodePaths(resolution), adapterOptions: { log: (line) => appendFileSync(options.log, `${line}\n`) } })
  const { query } = resolution.require(resolution.entryPath)
  const abortController = new AbortController()
  let timedOut = false
  let terminalCode = null
  const timer = setTimeout(() => {
    timedOut = true; abortController.abort()
    setTimeout(() => { finish(options.log, 124); process.exit(124) }, 250).unref()
  }, options.timeout * 1000)
  const stop = (code) => { terminalCode = code; clearTimeout(timer); abortController.abort(); finish(options.log, code); process.exitCode = code }
  // Windows has no POSIX SIGTERM/SIGINT exit-status contract; forced termination cannot promise 143/130 markers.
  process.once('SIGTERM', () => stop(143)); process.once('SIGINT', () => stop(130))
  let failed = false
  let initReceiptSeen = false
  let readOnlyReport = ''
  let servedModel = options.model
  const modelTracker = createModelTracker(options.model)
  const effort = options.variant
    ? { value: options.variant, origin: options.variantOrigin ?? 'override' }
    : resolveRoleVariant(options.role === 'tdd' ? 'code' : options.role, options.model)
  const totals = { input: 0, cache_creation: 0, cache_read: 0, output: 0 }
  appendFileSync(options.log, `variant=${effort.value} origin=${effort.origin} forced=false\n`)
  try {
    const queryOptions = composeSdkRoleQueryOptions({
      model: options.model,
      effort: effort.value,
      cwd: options.dir,
      settingSources: [],
      canUseTool: async (toolName, input) => executorCanUseTool(options.dir, launch.report, launch.readOnly, toolName, input, { knowledgeBaseIndex: options.knowledgeBaseIndex, profile: sdkRole.profile }),
      permissionMode: 'default',
      sandbox: { enabled: true, autoAllowBashIfSandboxed: false, allowUnsandboxedCommands: false, failIfUnavailable: true, credentials: executorSandboxCredentials() },
      settings: { permissions: { blockReadsOutsideWorkingDirectories: true, disableBypassPermissionsMode: 'disable' } },
      abortController,
      env: claudeExecutorEnv(process.env),
    }, sdkRole)
    const stream = query({ prompt: executorRepositoryPrompt(options, launch), options: queryOptions })
    for await (const message of stream) {
      modelTracker.observe(message)
      if (!initReceiptSeen && isPreInitNotice(message)) continue
      if (!initReceiptSeen && !(message.type === 'system' && (message.subtype === 'init' || message.subtype?.startsWith('hook_')))) throw new Error(`SDK executor initialization receipt never arrived: the first message was ${message.type}/${message.subtype ?? 'none'}`)
      if (message.type === 'system' && message.subtype === 'init') {
        initReceiptSeen = true
        if (message.model) servedModel = message.model
        assertSdkRoleReceipt(options.role, message, sdkRole)
      }
      if (message.type === 'result') {
        if (message.is_error) failed = true
        if (launch.readOnly && typeof message.result === 'string' && message.result.trim()) readOnlyReport = message.result
        const value = message.usage ?? {}
        totals.input += value.input_tokens ?? 0
        totals.cache_creation += value.cache_creation_input_tokens ?? 0
        totals.cache_read += value.cache_read_input_tokens ?? 0
        totals.output += value.output_tokens ?? 0
      }
    }
    if (!initReceiptSeen) throw new Error('SDK executor run ended without an initialization receipt')
    if (launch.readOnly && !existsSync(launch.report) && readOnlyReport) writeFileSync(launch.report, `${readOnlyReport.trim()}\n`)
    if (existsSync(launch.report)) appendFileSync(launch.report, `\nvariant=${effort.value} origin=${effort.origin} forced=false\n`)
  } catch (error) {
    if (!timedOut && terminalCode === null) { failed = true; appendFileSync(options.log, `${error instanceof Error ? error.stack ?? error.message : String(error)}\n`) }
  } finally {
    clearTimeout(timer)
  }
  const code = timedOut ? 124 : failed || !existsSync(launch.report) || statSync(launch.report).size === 0 ? 1 : 0
  const observed = modelTracker.result()
  const warnings = modelWarnings(observed, { name: 'executor' })
  if (warnings.length && terminalCode === null) {
    const text = `${warnings.join('\n')}\n`
    try { appendWarnings(options.log, launch.report, text) } catch { /* diagnostic writes must not lose usage or EXIT */ }
  }
  writeFileSync(`${options.log}.usage.json`, `${JSON.stringify({ receipt_for: path.basename(`${options.log}.usage.json`), directory: usageDirectory(options.dir), model: servedModel, totals, served_models: observed.runs.map((run) => run.model), fallbacks: observed.fallbacks, safeguard_notices: observed.notices }, null, 2)}\n`)
  if (terminalCode === null) finish(options.log, code)
  return terminalCode ?? code
}

function errorText(error) { return error instanceof Error ? error.message : String(error) }

function argumentRefusal(options, isWorker) {
  if (options.error) return `wt-claude-executor: ${options.error}\n${usage()}`
  if (!existsSync(options.dir) || !statSync(options.dir).isDirectory()) return `wt-claude-executor: --dir is not a directory: ${options.dir}`
  if (!existsSync(options.brief)) return `wt-claude-executor: --brief does not exist: ${options.brief}`
  return isWorker && !options.sdkPath ? 'wt-claude-executor: worker requires parent-resolved --sdk-path' : null
}

// Argument-only refusals come before the brief is read: they must not depend on filesystem
// shape (macOS tmpdir resolves through /private, which the brief's report-path check sees).
function requestRefusal(options) {
  try {
    assertHarnessAlias(options.model)
    assertClaudeExecutorModel(options.role, options.model, process.env)
    const refusal = options.variant ? variantRefusal(options.variant, options.model) : null
    if (refusal) return refusal
    executorBrief(options)
    return null
  } catch (error) { return `wt-claude-executor: ${errorText(error)}` }
}

function workerArgs(options, sdkPath) {
  const optional = (flag, value) => value ? [flag, value] : []
  return [process.argv[1], '--worker', '--sdk-path', sdkPath, '--dir', options.dir, '--model', options.model,
    ...optional('--variant', options.variant), ...optional('--variant-origin', options.variantOrigin),
    '--brief', options.brief, '--log', options.log, '--timeout', String(options.timeout), '--role', options.role,
    ...optional('--knowledge-base-index', options.knowledgeBaseIndex)]
}

function refuse(message) {
  process.stderr.write(`${message}\n`)
  return 2
}

async function main() {
  const isWorker = process.argv[2] === '--worker'
  const options = parseExecutorArgs(process.argv.slice(isWorker ? 3 : 2))
  if (options.help) { process.stdout.write(`${usage()}\n`); return 0 }
  const badArgument = argumentRefusal(options, isWorker)
  if (badArgument) return refuse(badArgument)
  ensureLaneHostDir(options.dir)
  const badRequest = requestRefusal(options)
  if (badRequest) return refuse(badRequest)
  if (isWorker) return worker(options)
  const resolution = resolveAgentSdk({ projectDir: options.dir, writableRoots: [options.dir] })
  const child = spawn(process.execPath, workerArgs(options, resolution.entryPath), { detached: true, stdio: 'ignore', env: claudeExecutorEnv(process.env) })
  child.unref()
  process.stdout.write(`pid=${child.pid}\nlog=${options.log}\n`)
  return 0
}

main().then((code) => { process.exitCode = code })
