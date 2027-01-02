import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { moduleSandbox } from './module-sandbox.js'
// @ts-expect-error committed function adapter
import { sourceFunctions } from '../../../../test-support/source-functions.mjs'

type Dependencies = Record<string, unknown>
type ProcessDouble = { env: NodeJS.ProcessEnv; argv: string[]; execPath: string; exitCode: number; stdout: { write: (text: string) => void }; stderr: { write: (text: string) => void }; once: (signal: string, callback: () => void) => void; exit: (code: number) => never }

// Dependencies, SDK stream, clock and detached child are supplied by the test file.
// Only moduleSandbox/sourceFunctions read committed source; there is no host execution here.
export function executorWorkerUnit(cli: string, dependencies: Dependencies, process: ProcessDouble) {
  const coreDir = path.join(path.dirname(cli), 'lib')
  const sandbox = moduleSandbox({ 'node:fs': dependencies.fs,
    'node:process': { platform: 'linux' },
    './host/lane-host-dir.mjs': dependencies.hostPaths,
    './host/repo-instructions.mjs': dependencies.repositoryInstructions,
    './host/adapter.mjs': { hostAdapter: dependencies.hostAdapter },
  }, { process, console, AbortController, Date })
  const core = sandbox.load(path.join(coreDir, 'claude-executor-core.mjs'))
  const role = sandbox.load(path.join(coreDir, 'sdk-role-profile.mjs'))
  const modules = ['claude-executor-env', 'pilot-model-config', 'lane-model-allowlist', 'model-fallback-core']
    .map(name => sandbox.load(path.join(coreDir, `${name}.mjs`)))
  const fallback = sandbox.load(path.join(coreDir, 'host/model-fallback-files.mjs'))
  return sourceFunctions(pathToFileURL(cli).href, ['finish', 'executorRepositoryPrompt', 'worker', 'errorText', 'argumentRefusal', 'requestRefusal', 'workerArgs', 'refuse', 'main'], {
    ...core, ...role, ...Object.assign({}, ...modules), ...fallback, ...dependencies,
    ...(dependencies.fs as object), path, fileURLToPath, process, Error, AbortController, Date,
    ensureLaneHostDir: () => {}, usageDirectory: (directory: string) => (dependencies.fs as { realpathSync: { native: (file: string) => string } }).realpathSync.native(directory),
    usage: () => 'Usage: node wt-claude-executor.mjs --dir <worktree> --model <alias> --brief <file> --role <tdd|critic|review|refutation> [--variant <name>] [--knowledge-base-index <path>] [--log <path>] [--timeout 5400]',
  })
}
