import * as fs from 'node:fs'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { unitHost } from './unit-host.mjs'

// Execute the complete CLI entry, including argv slicing and exit handling. Only the model
// transport and unrelated preflights are doubled; request/answer/manifest IO is real.
export const process = { execPath: '/fixture/node', env: { HOME: '/fixture/home', PATH: '',
  WT_OPENCODE_ENVELOPE_MODEL: 'fixture/model', WT_OPENCODE_ENVELOPE_FALLBACK_MODEL: 'fixture/fallback' } }
let instant = 1_800_000_000_000
export class Date extends globalThis.Date {
  constructor(...args) { super(...(args.length ? args : [instant])) }
  static now() { return instant }
}

function cache(host, file, exports) { host.cache.set(path.join(host.root, 'plugin/bin', file), { exports }) }

function dependencies(host, env, root) {
  const fence = { verifyOpencodeSkillFence: () => ({ ok: true }), verifyEffectiveOpencodeSkillDiscovery: () => ({ ok: true }),
    opencodeChildEnv: () => env, spawnOpencode: (run, bin, args, options) => run(bin, args, options) }
  cache(host, 'lib/opencode-skill-fence.mjs', fence)
  cache(host, 'lib/resolved-binary.mjs', { resolvedBinary: () => path.join(root, 'opencode') })
  cache(host, 'lib/external-model-env.mjs', { providerCredentialNames: () => [] })
  cache(host, 'lib/opencode-admission.mjs', { resolveOpencodeAdmission: () => null,
    requireOpencodeAdmission: () => {}, requireUnchangedRequest: () => {},
    freezeOpencodeSnapshot: () => {}, OpencodeAdmissionRefusal: class extends Error {} })
  cache(host, 'lib/host/process-signal-boundary.mjs', { reapProcessFamily: () => 0 })
  cache(host, 'lib/host/admission-snapshot.mjs', { snapshotEnvironment: (_snapshot, value) => value,
    watchSnapshotProcess: () => {}, absoluteSnapshotSpelling: (value) => value })
  cache(host, 'lib/guard-journal.mjs', { recordGuardEvent: () => {} })
  cache(host, 'lib/fail-open-trace.mjs', { writeFailOpenTrace: () => {} })
  cache(host, 'lib/host/entry-guard.mjs', { isInvokedDirectly: () => false })
  cache(host, 'lib/plugin-options.mjs', { resolveWorkflowToolboxOption: (name, options) => ({ value:
    options.explicit ?? (name.endsWith('fallback_model') ? 'fixture/fallback' : 'fixture/model') }) })
}

function modelResult(host, root, args, env) {
  const file = args[args.indexOf('-f') + 1], model = args[args.indexOf('--model') + 1]
  const task = fs.readFileSync(file, 'utf8')
  fs.writeFileSync(path.join(root, 'ran.txt'), 'task child started\n')
  fs.writeFileSync(path.join(root, 'argv.json'), JSON.stringify(args))
  if (env.WT_FAKE_PROMPT_CAPTURE) fs.writeFileSync(env.WT_FAKE_PROMPT_CAPTURE, task)
  if (env.WT_FAKE_MODEL_CAPTURE) fs.writeFileSync(env.WT_FAKE_MODEL_CAPTURE, model)
  const child = new EventEmitter()
  child.pid = 8000 + host.pending.length
  child.stdout = new EventEmitter(); child.stderr = new EventEmitter()
  if (env.WT_FAKE_CONCURRENCY_LOG) fs.appendFileSync(env.WT_FAKE_CONCURRENCY_LOG, 'enter\n')
  host.pending.push(() => {
    instant += 17; host.clock.value = instant
    if (env.WT_FAKE_CONCURRENCY_LOG) fs.appendFileSync(env.WT_FAKE_CONCURRENCY_LOG, 'leave\n')
    if (env.WT_FAKE_EXIT_CODE) child.stderr.emit('data', `requested model ${model}`)
    else child.stdout.emit('data', JSON.stringify({ part: { type: 'text', text: env.WT_FAKE_ANSWER ?? 'answer' } }))
    child.emit('close', Number(env.WT_FAKE_EXIT_CODE || 0), null)
  })
  return child
}

function transport(host, root) {
  return (bin, args, options) => {
    if (bin !== path.join(root, 'opencode')) throw Error(`unexpected model binary ${bin}`)
    if (args[0] === 'providers') {
      if (JSON.stringify(args) !== '["providers","list"]' || options.timeout !== 30000) throw Error('unexpected preflight')
      return { status: 0, stdout: '', stderr: '' }
    }
    checkModelCall(args, options)
    return modelResult(host, root, args, options.env)
  }
}

function checkModelCall(args, options) {
  if (args[0] !== 'run' || !args.includes('--auto') || args[args.indexOf('--format') + 1] !== 'json') throw Error('unexpected model argv')
  if (options.cwd !== args[args.indexOf('--dir') + 1] || JSON.stringify(options.stdio) !== '["ignore","pipe","pipe"]' || options.detached !== true) throw Error('unexpected model options')
}

/**
 * The path module of a CLI that runs over the runner's REAL files: the host's own. The unit host's default, the
 * virtual volume's, is for memory files; it drops a Windows drive (`C:\\Users\\…` would become `/Users/…`), so the
 * request, answer and argv paths would no longer name the real files on Windows.
 */
export function realFilesPath(hostPath = path) {
  return hostPath
}

function fixtureHost(entry, args, options) {
  const env = { ...process.env, ...options.env }
  const root = env.XDG_STATE_HOME || path.dirname(args.find((arg) => arg.endsWith('.json')) || args[args.indexOf('--dir') + 1] || entry)
  if (!env.XDG_STATE_HOME && env.HOME === '/fixture/home') env.HOME = root
  const host = unitHost({ nativeFs: confinedFiles(root), env, clock: { value: instant } })
  host.path = realFilesPath()
  host.process.exitCode = undefined
  host.pending = []; host.process.argv = [process.execPath, entry, ...args]
  host.process.cwd = () => root
  host.process.exit = (code) => { host.process.exitCode = code; host.finished = true }
  Object.assign(host.context, { AbortController, TextDecoder, TextEncoder,
    setTimeout: () => 1, clearTimeout: () => {} })
  dependencies(host, env, root)
  host.spawn = transport(host, root)
  return host
}

// Only application IO uses this adapter. unitHost loads committed source separately.
function confinedFiles(root) {
  const inside = (file) => {
    const relative = path.relative(root, String(file))
    if (relative.startsWith('..') || path.isAbsolute(relative)) throw Error('application IO outside fixture root')
  }
  const files = { ...fs }
  for (const name of ['readFileSync', 'writeFileSync', 'appendFileSync', 'mkdirSync', 'mkdtempSync',
    'existsSync', 'readdirSync', 'statSync', 'lstatSync', 'realpathSync', 'openSync', 'rmSync', 'unlinkSync']) {
    files[name] = (file, ...args) => {
      if (typeof file !== 'number') inside(file)
      return fs[name](file, ...args)
    }
  }
  return files
}

export function spawnSync(binary, argv, options) {
  if (binary === 'git') return fixtureGit(argv, options)
  if (binary !== process.execPath || options.encoding !== 'utf8') throw Error('unexpected CLI invocation')
  const [entry, ...args] = argv
  const host = fixtureHost(entry, args, options)
  host.load(entry)
  for (let turn = 0; host.process.exitCode === undefined && turn < 100; turn++) {
    for (const callback of host.pending.splice(0)) callback()
    host.run('')
  }
  if (host.process.exitCode === undefined) throw Error('CLI did not settle')
  return { status: host.process.exitCode, signal: null, stdout: host.stdout.join(''), stderr: host.stderr.join('') }
}

// This fixture checks output placement, not Git: an empty owned project stays empty.
function fixtureGit(args, options) {
  if (options.encoding !== 'utf8') throw Error('unexpected Git encoding')
  if (args[0] === 'init' && args[1] === '--quiet' && args.length === 3) {
    fs.mkdirSync(path.join(args[2], '.git'))
    return { status: 0, stdout: '', stderr: '', signal: null }
  }
  if (args[0] !== '-C' || args[2] !== 'status' || args[3] !== '--porcelain' || args.length !== 4) throw Error('unexpected Git argv')
  const stdout = fs.readdirSync(args[1]).filter((name) => name !== '.git').map((name) => `?? ${name}\n`).join('')
  return { status: 0, stdout, stderr: '', signal: null }
}
