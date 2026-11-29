import * as os from 'node:os'
import { describe, expect, it, vi } from 'vitest'

// The helper imports its getter from node:os; the module boundary is where a "skip when already 19" regression would
// read it, so this is the seam that really starts the process at niceness 19 (an injected option the helper never reads
// controls nothing).
vi.mock('node:os', async (importOriginal) => ({ ...(await importOriginal<typeof import('node:os')>()), getPriority: vi.fn(() => 19) }))

// @ts-expect-error runtime .mjs helper under plugin/bin/lib/
import { applyLanePriority, resolveIonice } from '../../../../plugin/bin/lib/host/lane-priority.mjs'

const call = (priority: string, options: Record<string, unknown>) => {
  const calls: unknown[][] = []
  const line = applyLanePriority(priority, { pid: 42, setPriority: (...a: unknown[]) => { calls.push(['set', ...a]) }, run: (...a: unknown[]) => { calls.push(['run', ...a]); return { status: 0 } }, resolve: () => '/usr/bin/ionice', ...options })
  return { line, calls }
}

describe('applyLanePriority (injected platform, run and setPriority)', () => {
  it('linux success sets niceness 19 and the idle I/O class', () => {
    const { line, calls } = call('low', { platform: 'linux' })
    expect(line).toBe('priority nice=19 ionice=idle')
    expect(calls).toEqual([['set', 42, 19], ['run', '/usr/bin/ionice', ['-c', '3', '-p', '42'], expect.anything()]])
  })
  // A worker that inherited niceness 19 must still get the setter call: the state the launcher card is about. The
  // getter is mocked at node:os, so the process really reads 19 here, whatever this host's own niceness is.
  it('an initial priority of 19 still calls the setter with 19', () => {
    expect(os.getPriority(42)).toBe(19)
    const { calls } = call('low', { platform: 'linux' })
    expect(calls[0]).toEqual(['set', 42, 19])
  })
  it('linux without ionice on an absolute PATH entry says so and still niceness 19', () => {
    expect(call('low', { platform: 'linux', resolve: () => null }).line).toBe('priority nice=19 ionice=unavailable (not found in a trusted system location)')
  })
  it('linux ionice failing to start or exiting non-zero is degraded, never a failure', () => {
    expect(call('low', { platform: 'linux', run: () => ({ error: new Error('boom') }) }).line).toBe('priority nice=19 ionice=unavailable (boom)')
    expect(call('low', { platform: 'linux', run: () => ({ status: 1 }) }).line).toBe('priority nice=19 ionice=unavailable (exit 1)')
  })
})

describe('applyLanePriority on other platforms and priorities', () => {
  it('darwin keeps niceness 19 and reports ionice unsupported', () => {
    const { line, calls } = call('low', { platform: 'darwin' })
    expect(line).toBe('priority nice=19 ionice=unsupported-platform')
    expect(calls).toEqual([['set', 42, 19]])
  })
  it('win32 uses the below-normal priority class, not 19', () => {
    const { line, calls } = call('low', { platform: 'win32' })
    expect(line).toBe('priority nice=below-normal ionice=unsupported-platform')
    expect(calls).toEqual([['set', 42, 10]])
  })
  it('a throwing setPriority is named and does not stop ionice', () => {
    const { line } = call('low', { platform: 'linux', setPriority: () => { throw new Error('EPERM') } })
    expect(line).toBe('priority nice=unavailable (EPERM) ionice=idle')
  })
  it('normal calls nothing', () => {
    const { line, calls } = call('normal', { platform: 'linux' })
    expect(line).toBe('priority normal')
    expect(calls).toEqual([])
  })
})

// Host-independent: the trusted resolver and the PATH string are injected, so nothing here reads the real
// filesystem, findOnPath, /bin/sh or the host's path delimiter. The real resolver's own behaviour is locked in the
// lane-sandbox tests; this file locks only that ionice goes through it and nothing else.
describe('default ionice resolution goes only through trustedSystemExecutable(name, PATH)', () => {
  const winPath = 'C:\\tools;relative'
  it('passes the name ionice and the given search path to the injected resolver, and returns its result', () => {
    const seen: unknown[][] = []
    const resolver = resolveIonice({ trusted: (...a: unknown[]) => { seen.push(a); return '/usr/bin/ionice' }, searchPath: winPath })
    expect(resolver('ionice')).toBe('/usr/bin/ionice')
    expect(seen).toEqual([['ionice', winPath]])
  })
  it('a refusal thrown by the resolver becomes { refusal: <message> } and the ionice=unavailable line', () => {
    const trusted = () => { throw new Error('untrusted ionice at C:\\tools\\ionice') }
    const resolver = resolveIonice({ trusted, searchPath: winPath })
    expect(resolver('ionice')).toEqual({ refusal: 'untrusted ionice at C:\\tools\\ionice' })
    expect(call('low', { platform: 'linux', resolve: resolver }).line).toBe('priority nice=19 ionice=unavailable (untrusted ionice at C:\\tools\\ionice)')
  })
  it('a non-Error throw is stringified into the refusal', () => {
    expect(resolveIonice({ trusted: () => { throw 'plain' }, searchPath: winPath })('ionice')).toEqual({ refusal: 'plain' })
  })
  it('null from the resolver becomes the not-found line', () => {
    const resolver = resolveIonice({ trusted: () => null, searchPath: winPath })
    expect(resolver('ionice')).toBeNull()
    expect(call('low', { platform: 'linux', resolve: resolver }).line).toBe('priority nice=19 ionice=unavailable (not found in a trusted system location)')
  })
  it.each(['win32', 'darwin'])('never consults the resolver on %s', (platform) => {
    let consulted = 0
    const resolver = resolveIonice({ trusted: () => { consulted += 1; return '/usr/bin/ionice' }, searchPath: winPath })
    const { line } = call('low', { platform, resolve: (...a: unknown[]) => resolver(...a) })
    expect(line).toContain('ionice=unsupported-platform')
    expect(consulted).toBe(0)
  })
  it('a normal priority never consults the resolver either', () => {
    let consulted = 0
    call('normal', { platform: 'linux', resolve: () => { consulted += 1; return null } })
    expect(consulted).toBe(0)
  })
})
