import type * as NativeFs from 'node:fs'
import { lotFiles as fs, tmpdir } from './lot11-memory-files.js'
import { EventEmitter } from 'node:events'
import path, { join } from 'node:path'
import { moduleSandbox } from './module-sandbox.js'

export type CliOptions = Record<string, unknown> & { repo: string; request: string; out: string; snapshot?: { signal: AbortSignal; writable: string } }
type Settings = {
  args?: string[]; env?: Record<string, string>; platform?: string; filesystem?: object | undefined
  admission?: (options: CliOptions, env: Record<string, string>, config: unknown) => Promise<string | null>
  snapshot?: (options: CliOptions, run: (options: CliOptions) => Promise<number>) => Promise<number>
}
type CliResult = { status: number; stdout: string; stderr: string; launches: Array<{ options: CliOptions; env: Record<string, string> }>; admissions: CliOptions[]; admissionEnvs: Record<string, string>[] }

export function secondOpinionFixture() {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'second-opinion-unit-')))
  const repo = join(root, 'repo'), request = join(repo, 'request.md'), out = join(root, 'out.log')
  fs.mkdirSync(repo)
  fs.writeFileSync(request, 'Review this repository.')
  return { root, repo, request, out, module: join(root, 'policy # space.mjs') }
}
export type Fixture = ReturnType<typeof secondOpinionFixture>

export async function secondOpinionCli(f: Fixture, settings: Settings = {}) {
  const result: CliResult = { status: 0, stdout: '', stderr: '', launches: [], admissions: [], admissionEnvs: [] }
  let complete!: () => void
  const done = new Promise<void>(resolve => { complete = resolve })
  const privateProcess = Object.assign(new EventEmitter(), {
    argv: ['node', 'wt-second-opinion.mjs', ...(settings.args ?? ['--request', f.request, '--out', f.out, '--repo', f.repo])],
    env: settings.env ?? { WT_SECOND_OPINION_ADMISSION: f.module }, platform: settings.platform ?? 'linux',
    cwd: () => f.repo, exit: (code: number) => { result.status = code; complete() },
    stdout: { write: (text: string) => { result.stdout += text } }, stderr: { write: (text: string) => { result.stderr += text } },
  })
  Object.defineProperty(privateProcess, 'exitCode', { set(code: number) { result.status = code; complete() } })
  const modules = cliModules(f, settings, result)
  moduleSandbox(modules, { process: privateProcess, AbortController }).load(new URL('../../../../../plugin/bin/wt-second-opinion.mjs', import.meta.url))
  await done
  return { ...result, listeners: privateProcess.eventNames() }
}

function cliModules(f: Fixture, settings: Settings, result: CliResult) {
  const realpath = Object.assign((file: string) => fs.realpathSync(path.resolve(f.repo, file)),
    { native: (file: string) => fs.realpathSync.native(path.resolve(f.repo, file)) })
  return {
    'node:crypto': { randomUUID: () => 'fixture-publication' },
    'node:path': { ...path, resolve: (...parts: string[]) => path.resolve(f.repo, ...parts) }, './lib/host/second-opinion-filesystem.mjs': { ...fs, realpathSync: realpath, ...settings.filesystem },
    './lib/host/adapter.mjs': { hostAdapter: { platform: settings.platform ?? 'linux' } },
    './lib/second-opinion-core.mjs': { createSecondOpinionDependencies: () => ({}),
      runSecondOpinion: (options: CliOptions, _dependencies: unknown, env: Record<string, string>) => {
        if (options.snapshot && fs.existsSync(options.snapshot.writable)) fs.writeFileSync(join(options.snapshot.writable, 'provider-scratch'), 'writable')
        result.launches.push({ options, env }); fs.writeFileSync(options.out, 'STUB LAUNCH\nEXIT=0\n'); return 0
      } },
    './lib/host/admission-options.mjs': { resolveAdmissionModule: (_variable: string, env: Record<string, string>) =>
      env.WT_SECOND_OPINION_ADMISSION === undefined ? null : { path: env.WT_SECOND_OPINION_ADMISSION, source: 'env' } },
    './lib/host/admission.mjs': { formatAdmissionError: formatError,
      boundedAdmission: async (options: CliOptions, env: Record<string, string>, config: unknown) => {
        result.admissions.push(options); result.admissionEnvs.push(env)
        return settings.admission ? settings.admission(options, env, config) : null
      } },
    './lib/host/second-opinion-snapshot.mjs': { withSecondOpinionSnapshot: settings.snapshot ?? (async (options: CliOptions, run: (options: CliOptions) => Promise<number>) =>
      run({ ...options, snapshot: { signal: new AbortController().signal, writable: join(f.root, 'runtime') } })) },
    './lib/host/opencode-request-files.mjs': { requestDigest: () => 'fixture-digest' },
    './lib/opencode-admission.mjs': { requireUnchangedRequest: () => {} },
    './lib/host/admission-snapshot.mjs': moduleSandbox({}, {}).load(new URL('../../../../../plugin/bin/lib/host/admission-snapshot.mjs', import.meta.url)),
  }
}

function formatError(error: unknown): string {
  try { return String(error instanceof Error ? error.message : error) } catch { return 'unprintable thrown value' }
}

export function windowsPublication(f: Fixture, failRetry = false, denialCode = 'EACCES', failRollback = false) {
  return {
    chmodSync(file: NativeFs.PathLike, mode: number) {
      if (failRollback && !(mode & 0o200)) throw new Error('rollback denied')
      fs.chmodSync(file, mode)
    },
    writeFileSync(file: NativeFs.PathOrFileDescriptor, text: string) {
      if (file === f.out) throw Object.assign(new Error('read-only output'), { code: 'EPERM' })
      fs.writeFileSync(file, text)
    },
    renameSync(from: NativeFs.PathLike, to: NativeFs.PathLike) {
      if (to === f.out) {
        if (!(fs.statSync(to).mode & 0o200)) throw Object.assign(new Error('read-only rename'), { code: 'EPERM' })
        if (failRetry) throw Object.assign(new Error('retry denied'), { code: denialCode })
      }
      fs.renameSync(from, to)
    },
  }
}
