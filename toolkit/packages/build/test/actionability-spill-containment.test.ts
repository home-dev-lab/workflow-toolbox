// The actionability producer hook can be handed a PATH instead of a payload: the harness
// diverts a large tool response to a file and says where it put it. That path comes from the
// tool response, so reading it unconditionally lets an untrusted value choose which file the
// hook opens.
//
// These rows lock the four bounds that make the read answerable. Each one is written so it
// FAILS if its bound is removed — the point of a containment test is that it can go red, and
// an "allowed path is read" row alone would stay green with every bound deleted.
//
// ⚠ Hermetic: the module runs in the in-process plugin loader with the real filesystem rooted in
// one private temporary directory per case. Its temp, home, state and config roots are injected
// through the loaded module's own environment, so neither the machine's HOME nor the runner's
// cwd nor process.env decides a verdict. The "outside" directory is a sibling that no injected
// root names, created and removed by the test itself.

import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
// @ts-expect-error test-only in-process adapter
import { importPlugin } from '../../../test-support/in-process-plugin.mjs'

const SPILL_MODULE = new URL('../../../../plugin/bin/lib/spill-containment.mjs', import.meta.url)
const made: string[] = []
afterEach(() => {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

type Guard = (path: unknown) => string | null
type Roots = { base: string; tmp: string; home: string; state: string; config: string; outside: string }

// Each row owns one private directory holding every root the module may consult.
function privateRoots(): Roots {
  const base = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'wt-spill-'))
  made.push(base)
  const roots = { base, tmp: join(base, 'tmp'), home: join(base, 'home'), state: join(base, 'state'),
    config: join(base, 'config'), outside: join(base, 'outside') }
  for (const dir of [roots.tmp, roots.home, roots.state, roots.config, roots.outside]) fs.mkdirSync(dir)
  return roots
}

function liveFiles(): typeof fs {
  return Object.fromEntries(Object.entries(fs).map(([key, value]) => [key,
    typeof value === 'function' ? (...args: unknown[]) => Reflect.apply(Reflect.get(fs, key), fs, args) : value])) as unknown as typeof fs
}

function rootEnv(roots: Roots): Record<string, string | undefined> {
  return { TMPDIR: roots.tmp, HOME: roots.home, XDG_STATE_HOME: roots.state, CLAUDE_CONFIG_DIR: roots.config,
    CLAUDE_PLUGIN_DATA: undefined, WT_ACTIONABLE_MAX_SPILL_BYTES: undefined }
}

// A fresh module instance whose process.env is exactly the given environment.
function guardWith(env: Record<string, string | undefined>): Guard {
  return importPlugin(SPILL_MODULE, { fs: liveFiles(), realFilesystem: true, cwd: '/', env }).readSpilledFileGuarded
}

function setup() {
  const roots = privateRoots()
  return { roots, guard: guardWith(rootEnv(roots)) }
}

describe('actionability spill-file containment', () => {
  it('reads a plain file inside an allowed root', () => {
    const { roots, guard } = setup()
    const p = join(roots.tmp, 'payload.json')
    fs.writeFileSync(p, '{"ok":true}')
    expect(guard(p)).toBe('{"ok":true}')
  })

  // THE case. Without the allow-list this returns the file's content.
  it('refuses a path outside every allowed root, even when the file exists and is readable', () => {
    const { roots, guard } = setup()
    const p = join(roots.outside, 'not-a-spill.txt')
    fs.writeFileSync(p, 'content the hook must not read')
    expect(guard(p)).toBeNull()
  })

  // ⚠ This row locks the PLAIN-FILE bound, not canonicalisation — measured, not assumed.
  // With the allow-list deleted it still passes, because `lstat` on a symlink reports a link
  // rather than a file. Naming it "canonicalisation" would have been a green proving nothing.
  it('refuses a symlink, because lstat sees a link and not a plain file', () => {
    const { roots, guard } = setup()
    const target = join(roots.outside, 'target.txt')
    fs.writeFileSync(target, 'escaped')
    const link = join(roots.tmp, 'link.txt')
    fs.symlinkSync(target, link)
    expect(guard(link)).toBeNull()
  })

  // THIS is the canonicalisation row. The final path IS a plain file, so the lstat bound lets
  // it through; only realpath sees that the directory above it leaves the allowed root.
  // Deleting the realpath call turns this red and leaves the row above green.
  it('refuses a real file reached THROUGH a symlinked directory that escapes the allowed root', () => {
    const { roots, guard } = setup()
    fs.writeFileSync(join(roots.outside, 'payload.json'), '{"escaped":true}')
    const linkedDir = join(roots.tmp, 'escape')
    fs.symlinkSync(roots.outside, linkedDir)
    // A plain file by lstat, inside an allowed root by string — and outside it by realpath.
    expect(guard(join(linkedDir, 'payload.json'))).toBeNull()
  })

  // The size cap, exercised through the env knob so the test writes kilobytes, not megabytes.
})

describe('actionability spill-file containment', () => {
  it('refuses a file larger than the cap', () => {
    const roots = privateRoots()
    const p = join(roots.tmp, 'big.json')
    fs.writeFileSync(p, 'x'.repeat(4096))
    expect(guardWith({ ...rootEnv(roots), WT_ACTIONABLE_MAX_SPILL_BYTES: '1024' })(p)).toBeNull()
  })

  it('refuses a relative path', () => {
    expect(setup().guard('relative/payload.json')).toBeNull()
  })

  it('refuses a directory, and anything that is not a plain file', () => {
    const { roots, guard } = setup()
    const sub = join(roots.tmp, 'sub')
    fs.mkdirSync(sub)
    expect(guard(sub)).toBeNull()
  })

  it('refuses a missing file without throwing', () => {
    const { roots, guard } = setup()
    expect(guard(join(roots.tmp, 'absent.json'))).toBeNull()
  })

  it('refuses a non-string path without throwing', () => {
    const { guard } = setup()
    expect(guard(undefined)).toBeNull()
    expect(guard('')).toBeNull()
  })
})

// The cap compares with `>`: a file of exactly the cap is read, one byte more is refused.
// An unset or empty knob (`Number('')` is 0, not positive) keeps the 8 MiB default.
describe('spill size cap boundaries', () => {
  const sized = (bytes: number) => {
    const roots = privateRoots()
    const p = join(roots.tmp, 'sized.json')
    fs.writeFileSync(p, 'y'.repeat(bytes))
    return { roots, p }
  }
  it.each([
    ['equal to the cap', '1024', 1024, 'read'],
    ['one byte over the cap', '1024', 1025, 'refused'],
    ['one byte under the cap', '1024', 1023, 'read'],
    ['under an empty knob', '', 4096, 'read'],
    ['under an unset knob', undefined, 4096, 'read'],
    ['under a non-numeric knob', 'lots', 4096, 'read'],
    ['under a zero knob', '0', 4096, 'read'],
  ])('a file %s is %s', (_label, knob, bytes, verdict) => {
    const { roots, p } = sized(bytes)
    const content = guardWith({ ...rootEnv(roots), WT_ACTIONABLE_MAX_SPILL_BYTES: knob })(p)
    expect(content).toBe(verdict === 'read' ? 'y'.repeat(bytes) : null)
  })
  it('an unset knob still refuses a file one byte over the 8 MiB default', () => {
    const { roots, p } = sized(8 * 1024 * 1024 + 1)
    expect(guardWith(rootEnv(roots))(p)).toBeNull()
  })
  it('an unset knob reads a file of exactly the 8 MiB default', () => {
    const { roots, p } = sized(8 * 1024 * 1024)
    expect(guardWith(rootEnv(roots))(p)?.length).toBe(8 * 1024 * 1024)
  })
})

// Each allowed root is named by one injected variable; every row reaches only through its own root.
describe('spill allowed roots come from the injected environment', () => {
  it('the state root parent is allowed, through XDG_STATE_HOME', () => {
    const { roots, guard } = setup()
    const p = join(roots.state, 'spill.json')
    fs.writeFileSync(p, 'state')
    expect(guard(p)).toBe('state')
  })
  it('without XDG_STATE_HOME (unset or empty) the state root falls back to HOME/.local/state', () => {
    for (const value of [undefined, '']) {
      const roots = privateRoots()
      const local = join(roots.home, '.local', 'state')
      fs.mkdirSync(local, { recursive: true })
      fs.writeFileSync(join(local, 'spill.json'), 'local-state')
      fs.writeFileSync(join(roots.state, 'spill.json'), 'injected-state')
      const guard = guardWith({ ...rootEnv(roots), XDG_STATE_HOME: value })
      expect(guard(join(local, 'spill.json'))).toBe('local-state')
      expect(guard(join(roots.state, 'spill.json'))).toBeNull()
    }
  })
})

describe('spill allowed roots come from the injected environment', () => {
  it('the config projects directory is allowed, through CLAUDE_CONFIG_DIR', () => {
    const { roots, guard } = setup()
    fs.mkdirSync(join(roots.config, 'projects'))
    fs.writeFileSync(join(roots.config, 'projects', 'spill.json'), 'config')
    fs.writeFileSync(join(roots.config, 'beside.json'), 'not projects')
    expect(guard(join(roots.config, 'projects', 'spill.json'))).toBe('config')
    expect(guard(join(roots.config, 'beside.json'))).toBeNull()
  })
  it('without CLAUDE_CONFIG_DIR (unset or empty) the config root falls back to HOME/.claude/projects', () => {
    for (const value of [undefined, '']) {
      const roots = privateRoots()
      fs.mkdirSync(join(roots.home, '.claude', 'projects'), { recursive: true })
      fs.writeFileSync(join(roots.home, '.claude', 'projects', 'spill.json'), 'home-config')
      fs.mkdirSync(join(roots.config, 'projects'))
      fs.writeFileSync(join(roots.config, 'projects', 'spill.json'), 'injected-config')
      const guard = guardWith({ ...rootEnv(roots), CLAUDE_CONFIG_DIR: value })
      expect(guard(join(roots.home, '.claude', 'projects', 'spill.json'))).toBe('home-config')
      expect(guard(join(roots.config, 'projects', 'spill.json'))).toBeNull()
    }
  })
  it('the temp root follows the injected TMPDIR, so the private base itself is outside', () => {
    const { roots, guard } = setup()
    fs.writeFileSync(join(roots.base, 'beside-tmp.json'), 'base')
    expect(guard(join(roots.base, 'beside-tmp.json'))).toBeNull()
  })
  it('a sibling whose name only starts with an allowed root is outside it', () => {
    const { roots, guard } = setup()
    // `<base>/tmp-sibling` shares the injected `<base>/tmp` root's spelling as a prefix.
    const sibling = join(roots.base, 'tmp-sibling')
    expect(sibling.startsWith(roots.tmp)).toBe(true)
    fs.mkdirSync(sibling)
    fs.writeFileSync(join(sibling, 'spill.json'), 'sibling')
    expect(guard(join(sibling, 'spill.json'))).toBeNull()
  })
})
