import { describe, expect, it, vi } from 'vitest'
import { inProcessCli } from '../../packages/build/test/helpers/in-process-cli.mjs'

function cleanupModule(platform = 'darwin', fs = {}) {
  const report = vi.fn()
  const result = inProcessCli(new URL('../suite-under-load.mjs', import.meta.url), {
    platform,
    modules: {
      'node:os': {}, 'node:fs': fs, 'node:path': {}, 'node:child_process': {},
      '../../plugin/bin/lib/host/entry-guard.mjs': { isInvokedDirectly: () => false },
      './require-suite-lease.mjs': { requireSuiteLease: async () => {} },
    },
    globals: { console: { error: report } },
  })
  return { stop: result.exports.stopLoadProcesses!, owns: result.exports.ownsLoadProcess!, report }
}

describe('suite-under-load cleanup', () => {
  it('reports an unverified child and still stops every later verified load process', () => {
    const { stop, report } = cleanupModule()
    const gone = { pid: 101, spawnfile: '/fixture/node', spawnargs: ['/fixture/node', '-e', ''], kill: vi.fn() }
    const live = { pid: 102, spawnfile: '/fixture/node', spawnargs: ['/fixture/node', '-e', 'while (true) {}'],
      signalCode: null as string | null, kill: vi.fn((signal: string) => { live.signalCode = signal }) }
    expect(() => stop([gone, live])).not.toThrow()
    expect(report).toHaveBeenCalledWith(expect.stringContaining('unverified load pid 101'))
    expect(gone.kill).not.toHaveBeenCalled()
    expect(live.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL')
    expect(live.signalCode).toBe('SIGKILL')
  })
})

describe('load-process ownership adapters', () => {
  it('reads the exact Linux command vector and rejects an unreadable identity', () => {
    const readFileSync = vi.fn((file: string, encoding: string) => {
      expect(encoding).toBe('utf8')
      if (file === '/proc/101/cmdline') throw Object.assign(new Error('gone'), { code: 'ENOENT' })
      expect(file).toBe('/proc/102/cmdline')
      return '/fixture/node\0-e\0while (true) {}\0'
    })
    const { stop, report } = cleanupModule('linux', { readFileSync })
    const gone = { pid: 101, kill: vi.fn() }
    const live = { pid: 102, kill: vi.fn() }
    stop([gone, live])
    expect(gone.kill).not.toHaveBeenCalled()
    expect(live.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL')
    expect(report).toHaveBeenCalledExactlyOnceWith('suite-under-load: unverified load pid 101; skipped (already exited or identity changed)')
    expect(readFileSync.mock.calls).toEqual([['/proc/101/cmdline', 'utf8'], ['/proc/102/cmdline', 'utf8']])
  })

  it.each([
    ['/other/node', '-e', 'while (true) {}'],
    ['/fixture/node', '-p', 'while (true) {}'],
    ['/fixture/node', '-e', ''],
  ])('rejects a different Linux command component: %j', (...argv) => {
    const { owns } = cleanupModule('linux', { readFileSync: () => `${argv.join('\0')}\0` })
    expect(owns({ pid: 102 })).toBe(false)
  })

  it('rejects an absent pid without consulting the host adapter', () => {
    const readFileSync = vi.fn(() => { throw new Error('must not read') })
    const { owns } = cleanupModule('linux', { readFileSync })
    expect(owns({})).toBe(false)
    expect(readFileSync).not.toHaveBeenCalled()
  })
})
