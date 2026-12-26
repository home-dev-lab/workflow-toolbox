import type * as NativeFs from 'node:fs'
import { fixtureFs as fs, fixtureTmpdir as tmpdir } from './helpers/lot-memory-fs.js'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { replaceSource, unitHost } from './helpers/unit-host.mjs'

const ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }) })

function fixture() {
  const root = path.resolve(fs.mkdtempSync(path.join(tmpdir(), 'skill-paths-unit-'))); roots.push(root)
  const env = { HOME: root, CLAUDE_CONFIG_DIR: root, XDG_STATE_HOME: root, WT_LANE_SANDBOX: 'off',
    WT_IDENTITY_MARKER: 'same', WT_EXTERNAL_MODEL_ENV_ALLOW: 'WT_IDENTITY_MARKER',
    OPENCODE_CONFIG: path.join(root, 'unsafe.json'), OPENAI_API_KEY: 'openai-key',
    GOOGLE_GENERATIVE_AI_API_KEY: 'google-key', AZURE_API_KEY: 'azure-key', AZURE_RESOURCE_NAME: 'azure-resource' }
  const host = unitHost({ nativeFs: fs, env }); host.path = path
  host.process.cwd = () => root
  host.process.exit = (code: number) => { host.process.exitCode = code }
  const cache = (name: string, exports: object) => host.cache.set(path.join(ROOT, 'plugin/bin', name), { exports })
  cache('lib/node:process', { platform: 'linux' })
  cache('lib/resolved-binary.mjs', { resolvedBinary: () => path.join(root, 'opencode') })
  cache('lib/host/lane-sandbox.mjs', { resolveLaneSandbox: () => ({ kind: 'none', wrap: (bin: string, args: string[]) => [bin, args], dispose() {} }), announceUnsandboxedLane() {}, announceDroppedBinds() {} })
  cache('lib/host/admission.mjs', { boundedAdmission() { throw new Error('unexpected policy') }, formatAdmissionError: (error: Error) => error.message })
  cache('lib/host/admission-snapshot-copy.mjs', { copyBoundedSnapshot() { throw new Error('unexpected snapshot') } })
  cache('lib/host/process-signal-boundary.mjs', { reapProcessFamily: () => 0 })
  cache('lib/fail-open-trace.mjs', { runFailOpenHookAsync: (_name: string, fn: () => void) => fn(), writeFailOpenTrace() {} })
  cache('lib/guard-journal.mjs', { recordGuardEvent() {} })
  host.run('', { AbortController, setTimeout: () => 1, clearTimeout() {} })
  const record: string[] = [], pending: (() => void)[] = []
  host.spawn = transport(root, record, pending)
  return { root, host, record, pending }
}

function transport(root: string, record: string[], pending: (() => void)[]) {
  return (bin: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => {
    expect(bin).toBe(path.join(root, 'opencode'))
    if (args[0] === '--version') return { status: 0, stdout: 'fixture-1', stderr: '' }
    if (args[0] === '--pure') return { status: 0, stdout: '[{"name":"workflow-toolbox-allowed-sentinel"}]', stderr: '' }
    if (args[0] === 'providers') { expect(args).toEqual(['providers', 'list']); return { status: 0 } }
    const env = options.env
    if (args[0] === 'debug') {
      expect(args).toEqual(['debug', 'skill'])
      record.push(`probe|${options.cwd}|${env.WT_IDENTITY_MARKER}|${env.OPENCODE_CONFIG ?? 'unset'}`)
      return { status: 0, stdout: '[]', stderr: '' }
    }
    expect(args[0]).toBe('run')
    const taskfile = args[args.indexOf('-f') + 1]!
    expect(path.isAbsolute(taskfile)).toBe(true)
    expect(fs.readFileSync(taskfile, 'utf8')).toMatch(/answer|review|observe/)
    record.push(runRecord(options.cwd, env))
    const stdout = '{"type":"text","part":{"text":"{\\"status\\":\\"clean\\"}"}}\n'
    if (!args.includes('--agent') || !args.includes('--auto')) return { status: 0, stdout, stderr: '' }
    return asyncChild(pending, stdout)
  }
}

function runRecord(cwd: string, env: NodeJS.ProcessEnv) {
  return `run|${cwd}|${env.WT_IDENTITY_MARKER}|${env.OPENCODE_CONFIG ?? 'unset'}|${env.OPENAI_API_KEY ?? 'unset'}|${env.GOOGLE_GENERATIVE_AI_API_KEY ?? 'unset'}|${env.AZURE_API_KEY ?? 'unset'}|${env.AZURE_RESOURCE_NAME ?? 'unset'}`
}

function asyncChild(pending: (() => void)[], stdout: string) {
  const child = Object.assign(new EventEmitter(), { pid: 4242, stdout: new EventEmitter(), stderr: new EventEmitter() })
  pending.push(() => {
    child.stdout.emit('data', stdout)
    child.emit('close', 0, null)
  })
  return child
}

function envelope(f: ReturnType<typeof fixture>, azure = false) {
  const source = path.join(f.root, 'tasks.json')
  fs.writeFileSync(source, JSON.stringify((azure ? ['one'] : ['one', 'two']).map(id => ({ id, prompt: 'answer' }))))
  f.host.process.argv = ['/node', path.join(ROOT, 'plugin/bin/wt-opencode-envelope.mjs'), source, '--dir', f.root,
    '--model', azure ? 'azure/gpt-5' : 'openai/gpt-5']
  f.host.load(f.host.process.argv[1]!)
  for (let turn = 0; turn < 20; turn++) { f.host.run(''); for (const callback of f.pending.splice(0)) callback() }
  expect(f.host.process.exitCode, f.host.stdout.join('')).toBe(0)
  expect(f.host.stdout.join('')).toContain('MANIFEST: ')
}

describe('all toolbox-owned OpenCode launch paths', () => {
  it('uses one sanitized cwd/environment/config context for envelope probe and fan-out spawns', () => {
    const f = fixture(); envelope(f)
    expect(f.record).toEqual([`probe|${f.root}|same|unset`,
      `run|${f.root}|same|unset|openai-key|unset|unset|unset`, `run|${f.root}|same|unset|openai-key|unset|unset|unset`])
  })
  it('passes only Azure credentials through envelope fan-out spawns', () => {
    const f = fixture(); envelope(f, true)
    expect(f.record).toEqual([`probe|${f.root}|same|unset`, `run|${f.root}|same|unset|unset|unset|azure-key|azure-resource`])
  })
  it('uses one sanitized cwd/environment/config context for intercept probe and spawn', () => {
    const f = fixture(), entry = path.join(ROOT, 'plugin/bin/wt-envelope-intercept-hook.mjs')
    const source = fs.readFileSync(entry, 'utf8')
    replaceSource(entry, source.replace('await runFailOpenHookAsync(HOOK, main)', 'void runFailOpenHookAsync(HOOK, main)'))
    const read = f.host.fs.readFileSync
    f.host.fs.readFileSync = ((file: NativeFs.PathOrFileDescriptor, ...args: Parameters<typeof fs.readFileSync> extends [unknown, ...infer Rest] ? Rest : never) => file === 0
      ? JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Agent', cwd: f.root,
        tool_input: { subagent_type: 'workflow-toolbox:opencode-verifier', prompt: 'OPENCODE_MODEL: openai/gpt-5\nreview' } }) : read(file, ...args)) as typeof fs.readFileSync
    try { f.host.load(entry); f.host.run('') } finally { replaceSource(entry, source) }
    expect(f.record).toEqual([`probe|${f.root}|same|unset`, `run|${f.root}|same|unset|openai-key|unset|unset|unset`])
    expect(JSON.parse(f.host.stdout.join('')).hookSpecificOutput.permissionDecision).toBe('allow')
  })
  it.each(['google/gemini-2.5-pro', 'azure/gpt-5'])('sanitizes the observer probe and spawn for %s', model => {
    const f = fixture()
    const observer = f.host.load(path.join(ROOT, 'plugin/bin/lib/observer-lane.mjs'))
    const result = observer.runObserverLane!({ projectDir: f.root, prompt: 'observe', timeoutSeconds: 5, model, binPath: path.join(f.root, 'opencode') }) as { outcome: object }
    expect(result.outcome).toEqual({ kind: 'clean' })
    expect(f.record).toEqual([`probe|${f.root}|same|unset`, model.startsWith('azure')
      ? `run|${f.root}|same|unset|unset|unset|azure-key|azure-resource` : `run|${f.root}|same|unset|unset|google-key|unset|unset`])
  })
})
