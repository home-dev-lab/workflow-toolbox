import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { unitHost, runEntry } from './unit-host.mjs'
import { fixedDate, NOW } from './unit-host-clock.mjs'

let now = NOW
export const setNow = (value) => { now = value }
const host = unitHost({ clock: { get value() { return now } } })
export const files = host.fs
files.mkdirSync('/tmp', { recursive: true })
export const process = { env: { HOME: '/fixture/home', USERPROFILE: '/fixture/home', CLAUDE_CONFIG_DIR: '/fixture/config',
  CLAUDE_PLUGIN_DATA: '/fixture/data', XDG_STATE_HOME: '/fixture/state', NPM_CONFIG_PREFIX: '/fixture/npm' },
  platform: 'linux', execPath: '/node', getuid: () => 1000 }
export const Date = fixedDate(() => now)

function payloadReader(child) {
  return (_input, callback) => {
    let payload = null
    try { payload = JSON.parse(child.fs.readFileSync(0, 'utf8')) } catch {}
    callback(payload)
  }
}

function fixtureHost(env, cwd) {
  const child = unitHost({ fs: files, env, clock: { get value() { return now } } })
  child.process.stdout.on = () => {}
  child.process.cwd = () => cwd
  child.spawn = (binary, args, options) => {
    if (binary !== '/node' || path.basename(args[0]) !== 'wt-spawn-registry-scan.mjs') throw new Error('unexpected command')
    if (options.encoding !== 'utf8' || options.timeout !== 10_000) throw new Error('unexpected scan options')
    return invoke(args[0], args.slice(1), { env, cwd })
  }
  const state = path.join(child.root, 'plugin/bin/lib/plugin-root-state.mjs')
  child.cache.set(state, { exports: { pluginRootState: () => ({ kind: 'current' }) } })
  child.cache.set(path.join(child.root, 'plugin/bin/lib/fail-open-trace.mjs'), {
    exports: { runFailOpenHook: (_name, fn) => fn() },
  })
  child.cache.set(path.join(child.root, 'plugin/bin/lib/host/read-hook-payload.mjs'), {
    exports: { readHookPayload: payloadReader(child) },
  })
  return child
}

function invoke(script, argv, options) {
  const child = fixtureHost(options.env ?? process.env, options.cwd ?? '/fixture')
  return runEntry(child, script, options.input ?? '', argv)
}

// Same transport envelope as spawnSync; execution and nested scan routing stay in-process.
export function spawnSync(binary, args, options) {
  if (binary !== '/node') throw new Error(`unexpected executable: ${binary}`)
  if (options.encoding !== 'utf8') throw new Error('hook invocation must request utf8')
  return invoke(args[0], args.slice(1), options)
}

const deliveryFile = fileURLToPath(new URL('../../../../../plugin/bin/lib/subagent-delivery-shape.mjs', import.meta.url))
const delivery = fixtureHost(process.env, '/fixture').load(deliveryFile)
export const finalTextIsDeliveredByHarness = delivery.finalTextIsDeliveredByHarness
export const workflowRunDirForTranscript = delivery.workflowRunDirForTranscript
