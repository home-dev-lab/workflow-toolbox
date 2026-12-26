import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { platform } from 'node:process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { moduleSandbox } from './helpers/entry-module-sandbox.js'

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const instant = 1_900_000_000_000
const process = { platform, pid: 123, env: {} }
let dedupFile: (file: string, tmp: string, hooks?: Record<string, unknown>) => boolean
let runSessionEnvDedup: (file: unknown, id: unknown, options?: Record<string, unknown>) => string | null
const roots: string[] = []
beforeEach(() => {
  const home = mkdtempSync(join(tmpdir(), 'session-home-')); roots.push(home)
  const subject = moduleSandbox(join(REPO_ROOT, 'plugin/bin/lib/host/session-env-dedup.mjs'), {
    modules: { 'node:fs': fs, 'node:os': { homedir: () => home },
      'node:crypto': { randomBytes: () => Buffer.from('abcdef01', 'hex') } },
    process, clock: () => instant,
  })
  dedupFile = subject.dedupFile as typeof dedupFile
  runSessionEnvDedup = subject.runSessionEnvDedup as typeof runSessionEnvDedup
})

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

interface Fixture {
  root: string
  envRoot: string
}

function directory(fx: Fixture, id: string): string {
  const dir = join(fx.envRoot, id)
  mkdirSync(dir, { recursive: true })
  return dir
}

function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'wt-session-env-dedup-'))
  const envRoot = join(root, 'session-env')
  mkdirSync(envRoot, { recursive: true })
  roots.push(root)
  return {
    root,
    envRoot,
  }
}

// The fixture root is the config dir the hook must find the session-env directory under.
function run(
  envFile: string | undefined,
  sessionId?: string,
  configDir?: string,
): { out: string; err: string; code: number | null } {
  let out = '', err = ''
  moduleSandbox(join(REPO_ROOT, 'plugin/bin/wt-session-env-dedup-hook.mjs'), { modules: {
    './lib/host/session-env-dedup.mjs': {
    readStdinJson: () => ({ session_id: sessionId }),
    runSessionEnvDedup: (file: unknown, id: unknown) => runSessionEnvDedup(file, id, {
      configDir: configDir ?? (envFile === undefined ? '' : dirname(dirname(dirname(envFile)))), home: '/fixture/home',
    }),
    } }, process: { env: { CLAUDE_ENV_FILE: envFile },
      stdout: { on: () => {}, write: (text: string) => { out += text } },
      stderr: { on: () => {}, write: (text: string) => { err += text } } },
  })
  return { out, err, code: 0 }
}

// Private directories retain native rename and descriptor semantics; the sandbox fixes clock,
// environment, pid and randomness. Windows' no-rewrite path has separate explicit cases below.
const POSIX_ONLY_REASON =
  'POSIX-only: deduplication renames over a file the hook holds open, which Windows refuses; win32 degrades to a no-op (see the degraded-path tests)'
function posixOnly(ctx: { skip: (note?: string) => void }): void {
  if (process.platform === 'win32') ctx.skip(POSIX_ONLY_REASON)
}

const L = {
  a: "export OPENAI_CODEX_SESSION_ID='abc-123'\n",
  b: "export CODEX_COMPANION_SESSION_ID='abc-123'\n",
  c: "export CLAUDE_PLUGIN_DATA='/home/u/.claude/plugins/data/codex'\n",
}

  it('collapses 300 repeats of three codex lines to the three distinct lines', (ctx) => {
    posixOnly(ctx)
    const fx = fixture()
    const file = join(directory(fx, 's1'), 'sessionstart-hook-1.sh')
    writeFileSync(file, (L.a + L.b + L.c).repeat(300))

    const r = run(file, 's1')

    expect(r).toMatchObject({ out: '', code: 0 })
    expect(readFileSync(file, 'utf8')).toBe(L.a + L.b + L.c)
  })

  it('keeps the last occurrence and preserves a value with an embedded quote byte-identically', (ctx) => {
    posixOnly(ctx)
    const fx = fixture()
    const file = join(directory(fx, 's1'), 'sessionstart-hook-1.sh')
    const tricky = `export NOTE='it'"'"'s fine'\n`
    writeFileSync(file, tricky + L.a + tricky + L.b)

    run(file, 's1')

    expect(readFileSync(file, 'utf8')).toBe(L.a + tricky + L.b)
  })

  it('A=1, A=2, A=1 becomes A=2, A=1', (ctx) => {
    posixOnly(ctx)
    const fx = fixture()
    const file = join(directory(fx, 's1'), 'sessionstart-hook-1.sh')
    writeFileSync(file, 'export A=1\nexport A=2\nexport A=1\n')

    run(file, 's1')

    expect(readFileSync(file, 'utf8')).toBe('export A=2\nexport A=1\n')
  })

  it.each([
    ['a $ expansion', 'export PATH="$PATH:x"\nexport PATH="$PATH:x"\n'],
    ['a tilde', 'export H=~/bin\nexport H=~/bin\n'],
    ['a command line', 'cd /tmp\ncd /tmp\nexport A=1\n'],
    ['a glob', 'export G=*.js\nexport G=*.js\n'],
    ['a backtick', 'export G="`id`"\nexport G="`id`"\n'],
  ])('leaves a file with %s byte-identical', (_name, content) => {
    const fx = fixture()
    const file = join(directory(fx, 's1'), 'sessionstart-hook-1.sh')
    writeFileSync(file, content)

    expect(run(file, 's1').code).toBe(0)
    expect(readFileSync(file, 'utf8')).toBe(content)
  })

  it('leaves a CRLF file untouched', () => {
    const fx = fixture()
    const file = join(directory(fx, 's1'), 'sessionstart-hook-1.sh')
    const content = 'export A=1\r\nexport A=1\r\n'
    writeFileSync(file, content)

    run(file, 's1')

    expect(readFileSync(file, 'utf8')).toBe(content)
  })

  it('keeps comments and blank lines in place, and preserves a missing trailing newline', (ctx) => {
    posixOnly(ctx)
    const fx = fixture()
    const file = join(directory(fx, 's1'), 'sessionstart-hook-1.sh')
    writeFileSync(file, '# head\nexport A=1\n\n# mid\nexport B=2\nexport A=1')

    run(file, 's1')

    expect(readFileSync(file, 'utf8')).toBe('# head\n\n# mid\nexport B=2\nexport A=1')
  })

  it('dedups the resumed session directory too, and touches no other session, symlink or foreign name', (ctx) => {
    posixOnly(ctx)
    const fx = fixture()
    const pre = directory(fx, 'old-session')
    const resumed = directory(fx, 'resumed-session')
    const other = directory(fx, 'other-session')
    const own = join(pre, 'sessionstart-hook-2.sh')
    const sibling = join(resumed, 'sessionstart-hook-5.sh')
    const bystander = join(other, 'sessionstart-hook-5.sh')
    const notes = join(resumed, 'notes.sh')
    const target = join(fx.root, 'target.sh')
    const dup = L.a.repeat(4)
    writeFileSync(own, dup)
    writeFileSync(sibling, dup)
    writeFileSync(bystander, dup)
    writeFileSync(notes, dup)
    writeFileSync(target, dup)
    symlinkSync(target, join(resumed, 'sessionstart-hook-9.sh'))

    const r = run(own, 'resumed-session')

    expect(r.code).toBe(0)
    expect(readFileSync(own, 'utf8')).toBe(L.a)
    expect(readFileSync(sibling, 'utf8')).toBe(L.a)
    expect(readFileSync(bystander, 'utf8')).toBe(dup)
    expect(readFileSync(notes, 'utf8')).toBe(dup)
    expect(readFileSync(target, 'utf8')).toBe(dup)
  })

  it('ignores an unsafe session_id', (ctx) => {
    posixOnly(ctx)
    const fx = fixture()
    const file = join(directory(fx, 's1'), 'sessionstart-hook-1.sh')
    writeFileSync(file, L.a.repeat(2))
    const outside = join(fx.root, 'x')
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, 'sessionstart-hook-1.sh'), L.a.repeat(2))

    run(file, '../x')

    expect(readFileSync(join(outside, 'sessionstart-hook-1.sh'), 'utf8')).toBe(L.a.repeat(2))
    expect(readFileSync(file, 'utf8')).toBe(L.a)
  })

  it('is a silent no-op without CLAUDE_ENV_FILE', () => {
    expect(run(undefined, 's1')).toEqual({ out: '', err: '', code: 0 })
  })

  it('does not touch a user-set CLAUDE_ENV_FILE that is not under session-env', () => {
    const fx = fixture()
    const venv = join(fx.root, 'venv', 'bin')
    mkdirSync(venv, { recursive: true })
    const activate = join(venv, 'activate.sh')
    const hookNamed = join(venv, 'sessionstart-hook-1.sh')
    writeFileSync(activate, L.a.repeat(3))
    writeFileSync(hookNamed, L.a.repeat(3))

    expect(run(activate, 's1')).toEqual({ out: '', err: '', code: 0 })
    expect(run(hookNamed, 's1')).toEqual({ out: '', err: '', code: 0 })
    expect(readFileSync(activate, 'utf8')).toBe(L.a.repeat(3))
    expect(readFileSync(hookNamed, 'utf8')).toBe(L.a.repeat(3))
  })

  it('warns naming the file and its size when non-literal content exceeds 64 KiB', () => {
    const fx = fixture()
    const file = join(directory(fx, 's1'), 'sessionstart-hook-1.sh')
    const body = 'echo "padding"\n'.repeat(5000)
    writeFileSync(file, body)

    const r = run(file, 's1')

    expect(r.code).toBe(0)
    const parsed = JSON.parse(r.out) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } }
    expect(parsed.hookSpecificOutput.hookEventName).toBe('SessionStart')
    expect(parsed.hookSpecificOutput.additionalContext).toContain(file)
    expect(parsed.hookSpecificOutput.additionalContext).toContain(`${Buffer.byteLength(body)} bytes`)
    expect(parsed.hookSpecificOutput.additionalContext).toContain('E2BIG')
    expect(parsed.hookSpecificOutput.additionalContext).toContain(
      'Files that could not be deduplicated contain non-literal lines, exceed 8 MiB, or could not be rewritten.',
    )
    expect(r.err.trim().split('\n')).toHaveLength(1)
    expect(readFileSync(file, 'utf8')).toBe(body)
  })

  it('stays silent at 64 KiB exactly', () => {
    const fx = fixture()
    const file = join(directory(fx, 's1'), 'sessionstart-hook-1.sh')
    writeFileSync(file, 'x'.repeat(65536))

    expect(run(file, 's1')).toEqual({ out: '', err: '', code: 0 })
  })

  it('counts size after dedup, so a deduplicated directory does not alarm', (ctx) => {
    posixOnly(ctx)
    const fx = fixture()
    const file = join(directory(fx, 's1'), 'sessionstart-hook-1.sh')
    writeFileSync(file, (L.a + L.b + L.c).repeat(2000))

    expect(run(file, 's1').out).toBe('')
    expect(readFileSync(file, 'utf8')).toBe(L.a + L.b + L.c)
  })

  it.skipIf(process.platform === 'win32')('preserves the file mode and leaves no temp file in session-env', () => {
    const fx = fixture()
    const d = directory(fx, 's1')
    const file = join(d, 'sessionstart-hook-1.sh')
    writeFileSync(file, L.a.repeat(3))
    chmodSync(file, 0o640)

    run(file, 's1')

    expect(readFileSync(file, 'utf8')).toBe(L.a)
    expect(statSync(file).mode & 0o777).toBe(0o640)
    expect(readdirSync(fx.envRoot)).toEqual(['s1'])
    expect(readdirSync(d)).toEqual(['sessionstart-hook-1.sh'])
  })

  it('removes stale temp files by exact name for its own directory only', () => {
    const fx = fixture()
    const file = join(directory(fx, 's'), 'sessionstart-hook-1.sh')
    directory(fx, 's-x')
    writeFileSync(file, L.a)
    const own = join(fx.envRoot, '.wt-session-env-dedup-s-sessionstart-hook-1.sh-123-abcdef01.tmp')
    const sibling = join(fx.envRoot, '.wt-session-env-dedup-s-x-sessionstart-hook-1.sh-123-abcdef01.tmp')
    const unrelated = join(fx.envRoot, '.wt-session-env-dedup-s-notes.tmp')
    const fresh = join(fx.envRoot, '.wt-session-env-dedup-s-sessionstart-hook-2.sh-123-abcdef02.tmp')
    for (const p of [own, sibling, unrelated, fresh]) {
      writeFileSync(p, 'x')
      utimesSync(p, new Date(instant), new Date(instant))
    }
    const old = new Date(instant - 120_000)
    for (const p of [own, sibling, unrelated]) utimesSync(p, old, old)

    run(file, 's')

    expect(existsSync(own)).toBe(false)
    expect(existsSync(sibling)).toBe(true)
    expect(existsSync(unrelated)).toBe(true)
    expect(existsSync(fresh)).toBe(true)
  })

  it('does not crash on a directory named like a hook file', (ctx) => {
    posixOnly(ctx)
    const fx = fixture()
    const d = directory(fx, 's1')
    mkdirSync(join(d, 'sessionstart-hook-1.sh'))
    const real = join(d, 'sessionstart-hook-2.sh')
    writeFileSync(real, L.a.repeat(2))

    expect(run(real, 's1').code).toBe(0)
    expect(readFileSync(real, 'utf8')).toBe(L.a)
  })

  it('carries bytes a parallel hook appends to the old inode between the rename and the final fstat', (ctx) => {
    posixOnly(ctx)
    const fx = fixture()
    const file = join(directory(fx, 's1'), 'sessionstart-hook-1.sh')
    writeFileSync(file, L.a.repeat(3))
    const tmp = join(fx.envRoot, '.wt-session-env-dedup-s1-sessionstart-hook-1.sh-1-abcdef01.tmp')
    // The parallel writer opened the file before the rename, so its fd follows the old inode.
    const writerFd = openSync(file, 'a')
    try {
      const changed = dedupFile(file, tmp, {
        afterRename: () => {
          writeSync(writerFd, L.b)
        },
      })
      expect(changed).toBe(true)
    } finally {
      closeSync(writerFd)
    }

    expect(readFileSync(file, 'utf8')).toBe(L.a + L.b)
    expect(existsSync(tmp)).toBe(false)
  })

  it('does not touch a session-env directory that is not under the active config directory', (ctx) => {
    posixOnly(ctx)
    const fx = fixture()
    const foreign = join(fx.root, 'project', 'session-env', 's1')
    mkdirSync(foreign, { recursive: true })
    const file = join(foreign, 'sessionstart-hook-1.sh')
    writeFileSync(file, L.a.repeat(3))

    expect(run(file, 's1', join(fx.root, 'other-config'))).toEqual({ out: '', err: '', code: 0 })
    expect(readFileSync(file, 'utf8')).toBe(L.a.repeat(3))
    expect(run(file, 's1', join(fx.root, 'project')).code).toBe(0)
    expect(readFileSync(file, 'utf8')).toBe(L.a)
  })

  it('stops deduplicating past the byte budget but keeps earlier files cleaned', (ctx) => {
    posixOnly(ctx)
    const fx = fixture()
    const d = directory(fx, 's1')
    const first = join(d, 'sessionstart-hook-1.sh')
    const second = join(d, 'sessionstart-hook-2.sh')
    writeFileSync(first, L.a.repeat(4))
    writeFileSync(second, L.b.repeat(4))

    runSessionEnvDedup(first, 's1', { configDir: fx.root, maxTotalBytes: Buffer.byteLength(L.a.repeat(4)) + 1 })

    expect(readFileSync(first, 'utf8')).toBe(L.a)
    expect(readFileSync(second, 'utf8')).toBe(L.b.repeat(4))
  })

  it('caps the files considered per directory', (ctx) => {
    posixOnly(ctx)
    const fx = fixture()
    const d = directory(fx, 's1')
    const first = join(d, 'sessionstart-hook-1.sh')
    const second = join(d, 'sessionstart-hook-2.sh')
    writeFileSync(first, L.a.repeat(3))
    writeFileSync(second, L.b.repeat(3))

    runSessionEnvDedup(first, 's1', { configDir: fx.root, maxFiles: 1 })

    expect(readFileSync(first, 'utf8')).toBe(L.a)
    expect(readFileSync(second, 'utf8')).toBe(L.b.repeat(3))
  })

  it('on win32 leaves a duplicated file byte-identical and creates no temp file', () => {
    const fx = fixture()
    const d = directory(fx, 's1')
    const file = join(d, 'sessionstart-hook-1.sh')
    writeFileSync(file, L.a.repeat(3))
    const tmp = join(fx.envRoot, '.wt-session-env-dedup-s1-sessionstart-hook-1.sh-1-abcdef01.tmp')

    expect(dedupFile(file, tmp, { platform: 'win32' })).toBe(false)
    expect(runSessionEnvDedup(file, 's1', { configDir: fx.root, platform: 'win32' })).toBeNull()

    expect(readFileSync(file, 'utf8')).toBe(L.a.repeat(3))
    expect(readdirSync(fx.envRoot)).toEqual(['s1'])
    expect(readdirSync(d)).toEqual(['sessionstart-hook-1.sh'])
  })

  it('on win32 still alarms over 64 KiB and says deduplication is unavailable on this platform', () => {
    const fx = fixture()
    const file = join(directory(fx, 's1'), 'sessionstart-hook-1.sh')
    const body = (L.a + L.b + L.c).repeat(2000)
    writeFileSync(file, body)

    const text = runSessionEnvDedup(file, 's1', { configDir: fx.root, platform: 'win32' })

    expect(text).toContain(`${Buffer.byteLength(body)} bytes`)
    expect(text).toContain('Deduplication is unavailable on this platform')
    expect(readFileSync(file, 'utf8')).toBe(body)
  })

  it('does not name the platform limit where deduplication runs', () => {
    const fx = fixture()
    const file = join(directory(fx, 's1'), 'sessionstart-hook-1.sh')
    writeFileSync(file, 'echo "padding"\n'.repeat(5000))

    const text = runSessionEnvDedup(file, 's1', { configDir: fx.root, platform: 'linux' })

    expect(text).not.toContain('unavailable on this platform')
  })

  it('through the public cleanup on this platform: dedups on POSIX, leaves the file byte-identical on win32', () => {
    const fx = fixture()
    const file = join(directory(fx, 's1'), 'sessionstart-hook-1.sh')
    writeFileSync(file, L.a.repeat(3))

    const r = run(file, 's1')

    expect(r).toMatchObject({ out: '', code: 0 })
    expect(readFileSync(file, 'utf8')).toBe(process.platform === 'win32' ? L.a.repeat(3) : L.a)
  })

  it('counts every hook file for the alarm, including those past the per-directory dedup cap', () => {
    const fx = fixture()
    const d = directory(fx, 's1')
    // 70 non-literal files of 1,023 bytes: 71,610 in total, but only 65,472 (under the alarm) in the first 64.
    for (let n = 1; n <= 70; n++) writeFileSync(join(d, `sessionstart-hook-${n}.sh`), `echo "${'x'.repeat(1015)}"\n`)

    const text = runSessionEnvDedup(join(d, 'sessionstart-hook-1.sh'), 's1', { configDir: fx.root })

    expect(text).toContain('holds 71610 bytes')
  })

  it.skipIf(process.platform === 'win32')('keeps the setgid bit when the platform allows it', (ctx) => {
    const fx = fixture()
    const file = join(directory(fx, 's1'), 'sessionstart-hook-1.sh')
    writeFileSync(file, L.a.repeat(3))
    chmodSync(file, 0o2640)
    if ((statSync(file).mode & 0o7777) !== 0o2640) ctx.skip('chmod to 02640 does not stick on this filesystem or group')

    run(file, 's1')

    expect(readFileSync(file, 'utf8')).toBe(L.a)
    expect(statSync(file).mode & 0o7777).toBe(0o2640)
  })

it.each([undefined, ''])('uses the private home for an unset or empty config override (%s)', (configDir) => {
  const config = mkdtempSync(join(tmpdir(), 'session-config-')); roots.push(config)
  const dir = join(config, '.claude', 'session-env', 's1')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'sessionstart-hook-1.sh')
  writeFileSync(file, 'echo "padding"\n'.repeat(5000))
  expect(runSessionEnvDedup(file, 's1', { configDir, home: config })).toContain('holds 75000 bytes')
})

it('executes the complete stdin entry with real private files and default adapter options', () => {
  const fx = fixture(), file = join(directory(fx, 's1'), 'sessionstart-hook-1.sh')
  writeFileSync(file, 'echo "padding"\n'.repeat(5000))
  const calls: unknown[] = [], out: string[] = [], err: string[] = []
  const host = { ...process, env: { CLAUDE_ENV_FILE: file, CLAUDE_CONFIG_DIR: fx.root },
    stdout: { on: (event: string) => calls.push(['stdout', event]), write: (text: string) => out.push(text) },
    stderr: { on: (event: string) => calls.push(['stderr', event]), write: (text: string) => err.push(text) } }
  moduleSandbox(join(REPO_ROOT, 'plugin/bin/wt-session-env-dedup-hook.mjs'), {
    modules: { 'node:fs': { ...fs, readFileSync: (target: fs.PathOrFileDescriptor, ...args: unknown[]) => {
      expect([target, ...args]).toEqual([0, 'utf8'])
      calls.push(['stdin', args]); return '{"session_id":"s1"}'
    } }, 'node:os': { homedir: () => fx.root }, 'node:crypto': { randomBytes: () => Buffer.from('abcdef01', 'hex') } },
    process: host, clock: () => instant,
  })
  expect(calls).toEqual([['stdin', ['utf8']], ['stdout', 'error'], ['stderr', 'error']])
  expect(JSON.parse(out.join('')).hookSpecificOutput).toEqual({ hookEventName: 'SessionStart', additionalContext: err.join('').slice(0, -1) })
  expect(err.join('')).toContain('holds 75000 bytes')
  expect(readFileSync(file, 'utf8')).toBe('echo "padding"\n'.repeat(5000))
})

it.each([[59_999, true], [60_000, true], [60_001, false]] as const)(
  'removes an owned temporary file only strictly beyond the stale limit (%s ms)', (age, remains) => {
    const fx = fixture(), file = join(directory(fx, 's1'), 'sessionstart-hook-1.sh')
    writeFileSync(file, L.a)
    const temporary = join(fx.envRoot, '.wt-session-env-dedup-s1-sessionstart-hook-2.sh-1-abcdef01.tmp')
    writeFileSync(temporary, 'old temporary')
    const time = new Date(instant - age)
    utimesSync(temporary, time, time)
    expect(run(file, 's1')).toEqual({ out: '', err: '', code: 0 })
    expect(existsSync(temporary)).toBe(remains)
  },
)

it.each([65_535, 65_536, 65_537])('compares the alarm with exact multibyte byte size (%s)', (size) => {
  const fx = fixture(), file = join(directory(fx, 's1'), 'sessionstart-hook-1.sh')
  const body = 'é'.repeat(Math.floor(size / 2)) + (size % 2 ? 'x' : '')
  writeFileSync(file, body)
  const result = run(file, 's1')
  expect(readFileSync(file, 'utf8')).toBe(body)
  if (size <= 65_536) expect(result).toEqual({ out: '', err: '', code: 0 })
  else {
    expect(JSON.parse(result.out).hookSpecificOutput.hookEventName).toBe('SessionStart')
    expect(result.err).toContain('holds 65537 bytes')
  }
})
