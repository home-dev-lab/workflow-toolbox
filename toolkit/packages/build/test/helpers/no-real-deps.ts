import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'

const launchers = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'] as const

/** Install only around a synchronous test body; the runner retains its startup timers. */
export function withoutRealDeps<T>(body: () => T): T {
  const restore = forbidRealDeps()
  try { return body() } finally { restore() }
}

export async function withoutRealDepsAsync<T>(body: () => Promise<T>): Promise<T> {
  const restore = forbidRealDeps()
  try { return await body() } finally { restore() }
}

function forbidRealDeps() {
  const restore: (() => void)[] = []
  const replace = (object: object, key: PropertyKey) => {
    const descriptor = Object.getOwnPropertyDescriptor(object, key)
    Object.defineProperty(object, key, { configurable: true, writable: true, value: () => { throw new Error(`real dependency forbidden: ${String(key)}`) } })
    restore.push(() => { if (descriptor) Object.defineProperty(object, key, descriptor); else Reflect.deleteProperty(object, key) })
  }
  try {
    replace(Date, 'now')
    replace(performance, 'now')
    replace(globalThis, 'setTimeout')
    for (const name of launchers) replace(childProcess, name)
    syncBuiltinESMExports()
  } catch (error) {
    for (const undo of restore.reverse()) undo()
    syncBuiltinESMExports()
    throw error
  }
  return () => {
    for (const undo of restore.reverse()) undo()
    syncBuiltinESMExports()
  }
}
