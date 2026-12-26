import { join } from 'node:path'
import { HOOK_SPAWN_TIMEOUT_MS } from '../../../../test-support/bounded-hook-spawn.mjs'

export const CANONICAL_ROOT_TEST_BUDGET_MS = HOOK_SPAWN_TIMEOUT_MS * 2 + 5_000

export type ProcessIdentity = {
  pid: number, argv: string[], startTime: number, startTimeApproximate?: boolean,
  image?: { name: string, path: string | null }, cwd?: string | null,
}

export function detachedIdentityMatches(expected: ProcessIdentity, inspect: (pid: number) => ProcessIdentity | null,
  sameIdentity: (expected: ProcessIdentity, actual: ProcessIdentity | null) => boolean, serverCommand: () => string[]) {
  const actual = inspect(expected.pid)
  const serverArgv = serverCommand()
  const startedAsServer = JSON.stringify(expected.argv) === JSON.stringify(serverArgv) ||
    (expected.argv.length === 1 && expected.argv[0] === serverArgv.join(' '))
  const serverTitleChanged = startedAsServer && actual?.argv.length === 1 && actual.argv[0] === 'wt-artifact-srv'
  return sameIdentity(expected, serverTitleChanged ? { ...actual, argv: expected.argv } : actual)
}

export function killWindowsTree<T>(pid: number, run: (command: string, args: string[], options: object) => T,
  systemRoot: string, timeout: number, includeTree = true) {
  return run(join(systemRoot, 'System32', 'taskkill.exe'), ['/PID', String(pid), ...(includeTree ? ['/T'] : []), '/F'],
    { timeout, windowsHide: true, stdio: 'ignore' })
}

export async function waitFor<T>(read: () => T | null | Promise<T | null>, timeoutMs: number,
  now: () => number, delay: (ms: number) => Promise<void>): Promise<T> {
  const deadline = now() + timeoutMs
  while (now() < deadline) {
    const value = await read()
    if (value !== null) return value
    await delay(25)
  }
  throw new Error(`timed out waiting for condition; predicate=${JSON.stringify(read.toString())}`)
}
