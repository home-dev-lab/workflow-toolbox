import { it as vitestIt, describe as vitestDescribe } from 'vitest'

let held: Array<() => unknown> | null = null
export const describe = new Proxy(vitestDescribe, {
  apply(target, receiver, args) {
    const parent = held, calls: Array<() => unknown> = []
    held = calls
    try { args[1]() } finally { held = parent }
    if (!calls.length) return
    const run = () => Reflect.apply(target, receiver, [args[0], () => { for (const call of calls) call() }])
    if (parent) parent.push(run)
    else return run()
  },
  get(target, key) {
    if (key === 'skipIf') return (condition: boolean) => condition ? () => {} : describe
    return Reflect.get(target, key)
  },
})

let native = false
export const sandboxIntegrationMode = () => native
export async function sandboxIntegrationCases() {
  native = true
  await import('../lane-sandbox.test.js')
}
const nativeTitles = new Set([
  'refuses a uniquely named untrusted executable on a writable PATH and names its path',
  'rejects a real global-config symlink into the worktree and never binds its {file:} key (POSIX planner)',
  'refuses egress from config beneath an additional writable --dir on the real filesystem (POSIX planner)',
  'refuses a real temp copy of the runner that lost its execute bit (chmod 644)',
  'refuses a real runtime-parent symlink into the writable worktree',
  'writes the private sanitized snapshot exclusively with modes 0700/0600 and disposes it',
  'uses real device/inode identities for hard-linked reference targets',
  'rejects symlinked private auth, injected API key and a foreign access-token subject, but merges a genuine refresh (POSIX planner)',
])
export function sandboxTests(): typeof vitestIt {
  const wrap = (target: typeof vitestIt): typeof vitestIt => new Proxy(target, {
    apply(test, receiver, args) {
      if (nativeTitles.has(args[0]) !== native) return
      const run = () => Reflect.apply(test, receiver, args)
      if (held) held.push(run)
      else return run()
    },
    get(test, key) {
      if (key === 'each') return (...rows: unknown[]) => wrap(Reflect.apply(test.each, test, rows))
      if (key === 'skipIf') return (condition: boolean) => wrap(test.skipIf(condition) as unknown as typeof test)
      return Reflect.get(test, key)
    },
  })
  return wrap(vitestIt)
}
