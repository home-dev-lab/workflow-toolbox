// Integration: real descriptor writes, inherited pipes and detached descendants are the dependency under test.
import { fork, spawnSync, spawn, HOOK_SPAWN_TIMEOUT_MS } from '../../../test-support/bounded-hook-spawn.mjs'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setTimeout as realSleep } from 'node:timers/promises'
import { sealedPluginCliEnv } from './helpers/sealed-plugin-cli-env.js'
import { exercise, running } from './admission-detach-cases.js'
import { containmentHostOverride } from './helpers/admission-platform.js'

const hasPidfds = process.platform === 'linux' && spawnSync('/usr/bin/python3', ['-I', '-c',
  'import os, signal; fd = os.pidfd_open(os.getpid()); signal.pidfd_send_signal(fd, 0); os.close(fd)',
], { stdio: 'ignore' }).status === 0
describe.skipIf(!hasPidfds)('Linux detached cleanup (requires python3/pidfd)', () => {
  describe.each([false, true])('inherited descriptors=%s', inherit => {
    it.each(['admit', 'refuse', 'throw', 'timeout', 'abort', 'sync-timeout'] as const)('stops detached helpers on %s', async mode => {
      await exercise(mode, inherit)
    })
  })
  it.each(['refuse', 'timeout'] as const)('stops nested helpers in separate sessions on %s', async mode => {
    await exercise(mode, true, true)
  })
  it('does not signal a process whose birth identity has changed', async () => {
    const { admissionCleanupIdentity, cleanupAdmissionDescendants } = await import(pathToFileURL(join(PLUGIN, 'bin/lib/host/admission-process.mjs')).href)
    const sibling = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: 'ignore' })
    const exited = once(sibling, 'exit')
    try {
      const identity = admissionCleanupIdentity(sibling)
      expect(identity).not.toBeNull()
      expect(await cleanupAdmissionDescendants(sibling, { ...identity, start: `${identity.start}0` })).toContain('birth identity changed')
      expect(running(sibling.pid!)).toBe(true)
      const stat = readFileSync(`/proc/${sibling.pid}/stat`, 'utf8')
      expect(['T', 't'].includes(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0]!)).toBe(false)
    } finally { sibling.kill('SIGKILL'); await exited }
  })
})

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')
const PLUGIN = process.env.WT_ADMISSION_STDIO_TEST_PLUGIN ?? join(ROOT, 'plugin')
const roots: string[] = []
const launchers = ['envelope', 'verify', 'second-opinion'] as const
type Launcher = typeof launchers[number]
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

// Both model routes are sealed unconditionally, even if admission is removed entirely.
function networkSeal(root: string, marker: string, platform: string) {
  const binary = join(root, 'fake-opencode.mjs')
  writeFileSync(binary, `import { writeFileSync } from 'node:fs';
    if (process.argv[2] === 'run') {
      writeFileSync(${JSON.stringify(marker)}, 'launched');
      console.log(JSON.stringify({ part: { type: 'text', text: 'SEALED ANSWER' } }));
    }`)
  const fence = `export const verifyOpencodeSkillFence = () => ({ ok: true });
    export const verifyEffectiveOpencodeSkillDiscovery = () => ({ ok: true });
    export const opencodeSkillFenceRefusal = reason => reason;
    export const effectiveSkillDiscoveryRefusal = result => result.reason;
    export const opencodeChildEnv = (env = process.env) => env;
    export const spawnOpencode = (spawnFn, bin, args, options) => spawnFn(process.execPath, [${JSON.stringify(binary)}, ...args], options);`
  const secondOpinion = `import { writeFileSync } from 'node:fs';
    export const createSecondOpinionDependencies = () => ({});
    export function runSecondOpinion(options) {
      writeFileSync(${JSON.stringify(marker)}, 'launched');
      writeFileSync(options.out, 'STUB LAUNCH\\nEXIT=0\\n'); return 0;
    }`
  const loader = join(root, 'seal-loader.mjs')
  writeFileSync(loader, `export async function load(url, context, next) {
    ${containmentHostOverride(platform)}
    if (url.endsWith('/lib/opencode-skill-fence.mjs')) return { format: 'module', shortCircuit: true, source: ${JSON.stringify(fence)} };
    if (url.endsWith('/lib/resolved-binary.mjs')) return { format: 'module', shortCircuit: true, source: ${JSON.stringify(`export const resolvedBinary = () => ${JSON.stringify(binary)};`)} };
    if (url.endsWith('/lib/second-opinion-core.mjs')) return { format: 'module', shortCircuit: true, source: ${JSON.stringify(secondOpinion)} };
    return next(url, context);
  }`)
  return loader
}

function fixture(launcher: Launcher, descriptor: number, platform: string = process.platform) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'admission-descriptors-')))
  roots.push(root)
  const repo = join(root, 'repo'); mkdirSync(repo)
  // A reviewed repository holds at least one file: an empty snapshot is refused before descriptor isolation runs.
  writeFileSync(join(repo, 'README.md'), 'fixture repository')
  const request = join(root, 'request.md'); writeFileSync(request, 'Review this repository.')
  const input = join(root, 'tasks.json'); writeFileSync(input, JSON.stringify([{ id: 'task', prompt: 'Review this repository.' }]))
  const policy = join(root, 'policy # space.mjs')
  writeFileSync(policy, `import { writeSync } from 'node:fs';
    writeSync(${descriptor}, 'policy import output\\n');
    export default () => {
      writeSync(${descriptor}, 'policy call output\\n');
      setTimeout(() => writeSync(${descriptor}, 'policy drain output\\n'), 10);
      return 'policy refuses';
    }`)
  const marker = join(root, 'launch.marker')
  const out = join(root, 'out.log')
  const variable = launcher === 'second-opinion' ? 'WT_SECOND_OPINION_ADMISSION' : `WT_OPENCODE_${launcher.toUpperCase()}_ADMISSION`
  const cli = launcher === 'second-opinion' ? 'wt-second-opinion.mjs' : `wt-opencode-${launcher}.mjs`
  const args = launcher === 'envelope' ? [input, '--dir', repo]
    : launcher === 'verify' ? ['--id', 'task', '--task-file', request, '--dir', repo]
      : ['--request', request, '--out', out, '--repo', repo]
  return { root, repo, policy, marker, out, variable, cli, args, platform, loader: networkSeal(root, marker, platform) }
}

function launch(f: ReturnType<typeof fixture>) {
  const env = sealedPluginCliEnv(f.root, {
    NODE_NO_WARNINGS: '1', WT_OPENCODE_ENVELOPE_ADMISSION: undefined,
    WT_OPENCODE_VERIFY_ADMISSION: undefined, WT_SECOND_OPINION_ADMISSION: undefined,
    WT_ENVELOPE_WORKDIR: join(f.root, 'envelope'), WT_VERIFIER_STREAM_DIR: join(f.root, 'streams'),
    [f.variable]: f.policy, [`${f.variable}_TIMEOUT_MS`]: '5000',
  })
  return spawnSync(process.execPath, ['--loader', pathToFileURL(f.loader).href, join(PLUGIN, 'bin', f.cli), ...f.args], {
    cwd: f.root, env, encoding: 'utf8', timeout: 15_000, killSignal: 'SIGKILL',
  })
}

function platformRefusal(variable: string, platform: string) {
  return `${variable}: containment unknown (${platform}): admission policy was not started; a native descendant container is unavailable`
}

describe.each(launchers)('admission descriptor isolation: %s', launcher => {
  describe.skipIf(process.platform !== 'linux').each(['linux'])('host=%s', platform => {
    it.each([1, 2])('captures descriptor %i writes at import, call and callback drain before refusal', descriptor => {
      const f = fixture(launcher, descriptor, platform)
      const result = launch(f)
      expect(result.status, result.stderr).toBe(3)
      expect(existsSync(f.marker)).toBe(false)
      // Only supported hosts run a supervisor; policy descriptor writes never escape.
      if (platform === 'linux') expect(result.stderr).toContain(`cleanup limitation (${platform})`)
      else expect(result.stderr).not.toContain('cleanup limitation')
      expect(result.stderr).not.toContain('policy import output')
      expect(result.stderr).not.toContain('policy call output')
      expect(result.stderr).not.toContain('policy drain output')
      const stderr = result.stderr.replace(/^.*: cleanup limitation \([^\n]+\n/m, '')
      const refusal = platform === 'linux' ? `${f.variable}: policy refuses` : platformRefusal(f.variable, platform)
      if (launcher === 'second-opinion') {
        expect(readFileSync(f.out, 'utf8')).toBe(`REFUSED: ${refusal}\nEXIT=3\n`)
        expect(result.stdout).toBe('')
        expect(stderr).toBe(`wt-second-opinion: ${refusal}\n`)
      } else {
        expect(result.stdout).toBe(`OPENCODE_REFUSED: ${refusal}\n`)
        expect(stderr).toBe('')
      }
    })
  })
})

function inheritedPipePolicy(f: ReturnType<typeof fixture>, descriptor: number, pending: boolean) {
  const pidFile = join(f.root, 'pipe-holder.pid')
  writeFileSync(f.policy, `import { spawn } from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    export default () => {
      const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], {
        stdio: ['ignore', ${descriptor === 1 ? "'inherit'" : "'ignore'"}, ${descriptor === 2 ? "'inherit'" : "'ignore'"}],
      });
      writeFileSync(${JSON.stringify(pidFile)}, String(helper.pid)); helper.unref();
      return ${pending ? 'new Promise(() => {})' : "'policy refuses'"};
    }`)
  return pidFile
}

async function policyReady(file: string) {
  // Only a stuck-fixture watchdog: correctness depends on publication, never elapsed startup time.
  const deadline = performance.now() + HOOK_SPAWN_TIMEOUT_MS
  while (!existsSync(file) && performance.now() < deadline) await realSleep(10)
  expect(existsSync(file), 'policy must publish its inherited pipe holder').toBe(true)
}

describe.each([1, 2])('admission inherited descriptor %i', descriptor => {
  describe.skipIf(process.platform !== 'linux').each(['linux'])('host=%s', platform => {
    it.each([true, false])('bounds the whole call while a descendant holds the pipe (pending=%s)', async pending => {
      const f = fixture('envelope', descriptor, platform)
      const pidFile = inheritedPipePolicy(f, descriptor, pending)
      const { boundedAdmission } = await import(pathToFileURL(join(PLUGIN, 'bin/lib/host/admission.mjs')).href)
      // Drive the admission deadline only after policy readiness; real startup has no timing oracle.
      const timeout = 60_000
      const timeoutVariable = `${f.variable}_TIMEOUT_MS`
      const env = sealedPluginCliEnv(f.root, { [f.variable]: f.policy, [timeoutVariable]: String(timeout) })
      if (pending) vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        const result = boundedAdmission({ repo: f.repo, request: {} }, env, {
          moduleVariable: f.variable, timeoutVariable, silent: true, host: { platform, fork },
        })
        if (pending) {
          await policyReady(pidFile)
          await vi.advanceTimersByTimeAsync(timeout)
        }
        const refusal = await result
        if (platform !== 'linux') {
          expect(refusal).toBe(platformRefusal(f.variable, platform))
          expect(existsSync(pidFile), 'unsupported hosts must not start the policy').toBe(false)
          return
        }
        expect(existsSync(pidFile), 'the descendant must actually start before the deadline').toBe(true)
        expect(refusal).toBe(`${f.variable}: ${pending ? `timed out after ${timeout} ms` : 'policy refuses'}`)
      } finally {
        vi.useRealTimers()
        // Defensive cleanup also makes red runs leave no helper behind.
        if (existsSync(pidFile)) {
          try { process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL') } catch { /* already exited */ }
        }
      }
    })
  })
})
