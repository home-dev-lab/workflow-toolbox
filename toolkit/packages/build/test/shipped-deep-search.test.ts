import { describe, expect, it } from 'vitest'
import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
// @ts-expect-error shipped dependency-free plugin source has no declaration file
import { detectProviders } from '../../../../plugins/wt-deep-search/src/detect.js'
// @ts-expect-error shipped dependency-free plugin source has no declaration file
import { startOpencode } from '../../../../plugins/wt-deep-search/src/deep/opencode.js'

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const PLUGIN = join(REPO_ROOT, 'plugins', 'wt-deep-search')
// The machine home-path half of this sweep, and the plugin's own node:test run, are real-dependency
// cases in shipped-deep-search.integration.test.ts.
const PRIVATE_ID = /(?<!\d)\d{19}(?!\d)/

describe('shipped wt-deep-search', () => {
  it('treats a POSIX EPERM process-group probe as still alive', () => {
    const timers: Array<() => void> = []
    const writes: string[] = []
    let probes = 0
    startOpencode(
      { prompt: 'full brief', dir: '/work', logPath: '/state/deep.log', timeoutMs: 90_000 },
      {
        appendFileSync: appendFileTo(writes),
        clearTimeout() {},
        closeSync() {},
        kill: () => {
          probes += 1
          throw Object.assign(new Error('not permitted'), { code: probes === 1 ? 'EPERM' : 'ESRCH' })
        },
        openSync: () => 8,
        platform: 'darwin',
        setTimeout: (callback: () => void) => { timers.push(callback); return timers.length },
        signalProcessFamily() {},
        spawn: () => ({ pid: 44, once() {}, unref() {} }),
      },
    )

    timers.shift()?.()
    timers.shift()?.()
    expect(writes).toEqual([])
    timers.shift()?.()
    expect(writes).toEqual(['\nTIMEOUT=90000\nEXIT=124\n'])
  })
  it('declares no dependency, at build time or at run time', () => {
    const manifest = JSON.parse(readFileSync(join(PLUGIN, 'package.json'), 'utf8'))
    expect(Object.keys(manifest.dependencies ?? {})).toEqual([])
    expect(Object.keys(manifest.devDependencies ?? {})).toEqual([])
  })
})

describe('shipped wt-deep-search', () => {
  it('persists the Windows filesystem casing instead of PATHEXT casing', () => {
    const candidate = 'C:\\tools\\opencode.CMD'
    const fs = {
      constants: { R_OK: 4, X_OK: 1 },
      existsSync: (path: string) => path === candidate,
      statSync: () => ({ isDirectory: () => false, isFile: () => true }),
      accessSync: () => {},
      realpathSync: (path: string) => path,
      readdirSync: () => ['opencode.cmd'],
    }

    expect(detectProviders({ PATH: 'C:\\tools' }, fs, { platform: 'win32' }).opencode).toEqual({
      available: true,
      path: 'C:\\tools\\opencode.cmd',
    })
  })
  it('its cross-platform verdict matches the hook home resolution', () => {
    const verdict = readFileSync(join(PLUGIN, 'CROSS-PLATFORM.md'), 'utf8')
    expect(verdict).not.toContain('That copy still reads `HOME` alone and still joins with `/`.')
    expect(verdict).toContain('`USERPROFILE`')
    expect(verdict).toContain('`HOMEDRIVE` plus `HOMEPATH`')
  })
  it('contains no private 19-digit identifier', () => {
    const hits: string[] = []
    // A recursive listing of committed plugin files; like a Dirent walk, it never follows a symlink.
    for (const name of readdirSync(PLUGIN, { recursive: true, encoding: 'utf8' })) {
      if (!lstatSync(join(PLUGIN, name)).isFile()) continue
      const text = readFileSync(join(PLUGIN, name), 'utf8')
      if (PRIVATE_ID.test(text)) hits.push(relative(REPO_ROOT, join(PLUGIN, name)))
    }
    expect(hits).toEqual([])
  })
})
import { appendFileTo } from '../../../test-support/captured-output.mjs'
