import { laneSuiteLockPriority } from './suite-lock-priority.mjs'
import { launcherId } from './host/launcher-events.mjs'

const PNPM_VERIFY_DEPS_ENV = 'pnpm_config_verify_deps_before_run'
export const PNPM_VERIFY_DEPS_SPELLINGS = Object.freeze([PNPM_VERIFY_DEPS_ENV, PNPM_VERIFY_DEPS_ENV.toUpperCase()])
export const callerVerifyDeps = (env) => PNPM_VERIFY_DEPS_SPELLINGS.filter((name) => env[name] !== undefined).map((name) => [name, env[name]])

/** Carry lane priority and launcher identity, preserving either caller-owned pnpm spelling. */
export function laneWorkerEnv(env, lockPriority, launcherAgentId = env.WT_LAUNCHER_AGENT) {
  const verifyDeps = callerVerifyDeps(env).length ? {} : { [PNPM_VERIFY_DEPS_ENV]: 'false' }
  return { ...env, ...verifyDeps, ...(launcherAgentId ? { WT_LAUNCHER_AGENT: launcherId(launcherAgentId) } : {}), WT_SUITE_LOCK_CONTEXT: 'lane', WT_SUITE_LOCK_PRIORITY: laneSuiteLockPriority({ priority: lockPriority ?? undefined }, env) }
}
