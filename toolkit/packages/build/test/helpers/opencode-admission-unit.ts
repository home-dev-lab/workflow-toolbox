import * as path from 'node:path'
import { inProcessCli } from './in-process-cli.mjs'

type Admission = { path: string; source?: string } | null
type Options = { repo: string; request: string }
type Bounded = (options: Options, env: Record<string, string>, settings: Record<string, unknown>) => Promise<string | null>
type Bridge = {
  OpencodeAdmissionRefusal: new (reason: string) => Error
  requireOpencodeAdmission: (options: Options, env: Record<string, string>, variable: string, admission: Admission) => Promise<void>
  requireUnchangedRequest: (file: string, digest: string, variable: string, admission: Admission, signal?: { aborted: boolean }) => void
  resolveOpencodeAdmission: (variable: string, env: Record<string, string>) => Admission
}

export function opencodeAdmissionUnit() {
  const calls: unknown[][] = []
  const unavailable = () => { throw new Error('unexpected external dependency') }
  const bounded = inProcessCli(new URL('../../../../../plugin/bin/lib/host/admission.mjs', import.meta.url), {
    modules: { 'node:path': path,
      './admission-options.mjs': { resolveAdmissionModule: unavailable },
      './admission-process.mjs': { reportAdmissionCleanup: unavailable, formatAdmissionError: (error: Error) => error.message },
      './admission-containment.mjs': { admissionContainmentHost: unavailable } },
  }).exports.boundedAdmission as Bounded
  const state = { digest: 'admitted', verdict: null as string | null, error: null as Error | null }
  const bridge = inProcessCli(new URL('../../../../../plugin/bin/lib/opencode-admission.mjs', import.meta.url), {
    modules: {
      './host/admission.mjs': { boundedAdmission: (options: unknown, env: unknown, settings: unknown) => {
        calls.push(['admission', options, env, settings]); return Promise.resolve(state.verdict)
      }, formatAdmissionError: (error: Error) => error.message },
      './host/opencode-request-files.mjs': { requestDigest: (file: string) => {
        calls.push(['digest', file]); if (state.error) throw state.error; return state.digest
      } },
      './host/admission-options.mjs': { resolveAdmissionModule: (variable: string, env: Record<string, string>) => {
        if (state.error) throw state.error
        return env[variable] === undefined ? null : { path: env[variable], source: 'env' }
      } },
      './host/admission-snapshot.mjs': { createAdmissionSnapshot: unavailable },
    },
  }).exports as unknown as Bridge
  return { ...bridge, bounded, state, calls }
}
