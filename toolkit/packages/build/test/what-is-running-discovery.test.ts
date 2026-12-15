import { createRequire } from 'node:module'
import * as fs from 'node:fs'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync as write } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve, sep, win32 } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { canonical } from './helpers/what-is-running-path.js'
// @ts-expect-error Host-loaded JavaScript module.
import { detectArtifactUrl, markdownToHtml, SNAPSHOT_PROGRAM } from '../../../../plugin/hooks/snapshot-program.js'
// @ts-expect-error Host-loaded JavaScript module.
import { renderPane, WORKFLOW_TOOLBOX_LAYOUT } from '../../../../plugin/hooks/hooks.js'
// @ts-expect-error Host-loaded JavaScript module.
import { redactCommand } from '../../../../plugin/hooks/text-sanitize.js'
// @ts-expect-error ESM runtime module.
import { createProcfs } from '../../../../plugin/bin/lib/host/procfs.mjs'

const NOW = '2026-09-12T12:30:00Z'
const CARD = '1234567890123456789'
const roots: string[] = []
const require = createRequire(import.meta.url)
type Row = { id: string; worktree: string; label: string; model?: string; activity: string; elapsed: string; project: string; lanes?: Row[]; sources?: Record<string, string> }
type Availability = { status: string; reason?: string }
type Snapshot = { rows: Row[]; discovery: string; detailLimits: string[]; scanLimits: string[]; suiteLock: { status: string; worktree?: string }; collectors: { work: { availability: Availability }; processes: { availability: Availability } } }
type Reads = { walks: string[]; git: string[] }

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW) })
afterEach(() => { vi.useRealTimers(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function writeFileSync(file: string, value: string) {
  write(file, value)
  utimesSync(file, new Date(NOW), new Date(NOW))
}

function fixture(extra: Record<string, unknown> = {}, parent = tmpdir()) {
  const root = canonical(mkdtempSync(join(parent, 'wir-discovery-')))
  roots.push(root)
  const config = {
    configDir: join(root, 'config'), livenessDir: join(root, 'liveness'), suiteRoot: join(root, 'project', 'suite'),
    procRoot: join(root, 'proc'), suiteLockRoot: join(root, 'lock'), now: NOW, clockTicks: 100,
    platform: 'linux', processEnv: {}, layout: WORKFLOW_TOOLBOX_LAYOUT, readOnly: true,
    catalogueFile: join(root, 'catalogue.json'), ...extra,
  }
  for (const dir of [join(config.configDir, 'plugins', 'store'), join(config.configDir, 'plugins', 'data'), config.livenessDir,
    join(config.suiteRoot, 'worktrees'), config.procRoot]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(config.procRoot, 'uptime'), '3600 0')
  return { root, config }
}
type Fixture = ReturnType<typeof fixture>

const discoveryRoots = [
  ['lifecycle store', (f: Fixture) => join(f.config.configDir, 'plugins', 'store')],
  ['liveness records', (f: Fixture) => f.config.livenessDir],
  ['spawn registry', (f: Fixture) => join(f.config.configDir, 'plugins', 'data')],
  ['worktrees', (f: Fixture) => join(f.config.suiteRoot, 'worktrees')],
] as const

it.each(discoveryRoots)('treats a missing %s root as empty work discovery', async (_name, rootPath) => {
  const f = fixture()
  const normal = (await collect(f)).collectors.work.availability
  rmSync(rootPath(f), { recursive: true })
  const snapshot = await collect(f)
  expect(snapshot.discovery).toBe('available')
  expect(snapshot.collectors.work.availability).toEqual(normal)
  expect(snapshot.collectors.work.availability.reason).toBeUndefined()
})

// Windows directory symlinks can require elevated privileges or Developer Mode.
it.skipIf(process.platform === 'win32').each(discoveryRoots)(
  'keeps a dangling symlink %s root unknown', async (name, rootPath) => {
    const f = fixture(), dir = rootPath(f)
    rmSync(dir, { recursive: true })
    symlinkSync(join(f.root, 'absent-target'), dir, 'dir')
    const snapshot = await collect(f)
    expect(snapshot.discovery).toBe('unknown')
    expect(snapshot.collectors.work.availability).toEqual({ status: 'unknown', reason: 'unavailable: ' + name })
  },
)

it.skipIf(process.platform === 'win32')('keeps a root below a dangling ancestor symlink unknown', async () => {
  const f = fixture()
  rmSync(f.config.suiteRoot, { recursive: true })
  symlinkSync(join(f.root, 'absent-target'), f.config.suiteRoot, 'dir')
  const snapshot = await collect(f)
  expect(snapshot.discovery).toBe('unknown')
  expect(snapshot.collectors.work.availability).toEqual({ status: 'unknown', reason: 'unavailable: worktrees' })
})

// Inject EACCES at the fs boundary so privileges cannot bypass the case.
it.each(discoveryRoots)(
  'keeps an unreadable %s root unknown', async (name, rootPath) => {
    const f = fixture(), dir = rootPath(f)
    const opendirSync = (file: fs.PathLike, options?: Parameters<typeof fs.opendirSync>[1]) => {
      if (String(file) === dir) throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
      return fs.opendirSync(file, options)
    }
    const snapshot = await collect(f, undefined, { opendirSync } as Partial<typeof fs>)
    expect(snapshot.discovery).toBe('unknown')
    expect(snapshot.collectors.work.availability).toEqual({ status: 'unknown', reason: 'unavailable: ' + name })
  },
)

it.each(discoveryRoots)('keeps a non-directory %s root unknown', async (name, rootPath) => {
  const f = fixture(), dir = rootPath(f)
  rmSync(dir, { recursive: true })
  writeFileSync(dir, 'not a directory\n')
  const snapshot = await collect(f)
  expect(snapshot.discovery).toBe('unknown')
  expect(snapshot.collectors.work.availability).toEqual({ status: 'unknown', reason: 'unavailable: ' + name })
})

function worktree(f: Fixture, name: string, brief = false) {
  const wt = join(f.config.suiteRoot, 'worktrees', name)
  mkdirSync(wt, { recursive: true })
  if (brief) {
    mkdirSync(join(wt, '.lane'))
    writeFileSync(join(wt, '.lane', 'brief.md'), '# Discovery witness\n')
    writeFileSync(join(wt, '.lane', 'run.log'), 'working\n')
  }
  return wt
}

function pid(f: Fixture, number: number, args: string[], cwd?: string, ppid = 1) {
  const dir = join(f.config.procRoot, String(number))
  mkdirSync(dir)
  writeFileSync(join(dir, 'status'), `Name:\t${basename(args[0]!)}\nPPid:\t${ppid}\n`)
  writeFileSync(join(dir, 'cmdline'), args.join('\0') + '\0')
  writeFileSync(join(dir, 'stat'), `${number} (test) S ${Array(18).fill('0').join(' ')} 6000`)
  if (cwd) symlinkSync(cwd, join(dir, 'cwd'), 'junction')
}

function liveness(f: Fixture, name: string, wt: string | null, fresh = true, card = CARD) {
  const file = join(f.config.livenessDir, name + '.json')
  writeFileSync(file, JSON.stringify({ scope: 'card:' + card, worktree: wt, updatedAt: fresh ? NOW : '2026-09-11T12:30:00Z' }))
  const at = new Date(fresh ? NOW : '2026-09-11T12:30:00Z')
  utimesSync(file, at, at)
}

function holder(f: Fixture, cwd: string) {
  mkdirSync(join(f.config.suiteLockRoot, 'lock.d'), { recursive: true })
  writeFileSync(join(f.config.suiteLockRoot, 'lock.d', 'holder.json'), JSON.stringify({
    pid: 700, cwd, argv: ['node', 'wt-suite-lock.mjs', 'run', '--', 'pnpm', 'test'], startedAt: NOW,
  }))
}

async function collect(f: Fixture, reads?: Reads, fsOverride: Partial<typeof fs> = {}): Promise<Snapshot> {
  const override = process.env.WT_WIR_DISCOVERY_PROGRAM
  const program = override ? (await import(/* @vite-ignore */ pathToFileURL(override).href)).SNAPSHOT_PROGRAM : SNAPSHOT_PROGRAM
  let output = ''
  const processStub = { pid: 9900, argv: ['node', 'collector', JSON.stringify(f.config)], platform: process.platform, env: {},
    kill: () => true, stdout: { write: (text: string) => { output += text } } }
  Function('require', 'process', 'laneHostDir', 'ensureLaneHostDir', 'createProcfs', program)(
    measuredRequire(f, reads, fsOverride), processStub, (wt: string) => join(wt, '.host'), () => undefined, createProcfs,
  )
  return JSON.parse(output)
}

function measuredRequire(f: Fixture, reads?: Reads, fsOverride: Partial<typeof fs> = {}) {
  return (name: string) => {
    if (name === 'node:fs') return { ...fs, accessSync: () => { throw new Error('Host executable lookup is sealed') }, opendirSync: (dir: string) => {
      if (reads && worktreeRead(dir, canonical(join(f.config.suiteRoot, 'worktrees'))) && new Error().stack?.includes('freshestWrite')) reads.walks.push(dir)
      return fs.opendirSync(dir)
    }, ...fsOverride }
    if (name === 'node:child_process') return { spawnSync: (command: string, _args: string[], options: { cwd: string }) => {
      if (command !== 'git') throw new Error('Unexpected command: ' + command)
      reads?.git.push(options.cwd)
      return { status: 1, stdout: '', stderr: '' }
    } }
    if (name === 'node:os') return { homedir: () => f.root }
    if (name === 'node:path') return require(name)
    throw new Error('Unexpected collector dependency: ' + name)
  }
}

function worktreeRead(dir: string, root: string, separator = sep) {
  return dir.startsWith(root + separator)
}

function rowIds(rows: Row[]): string[] {
  return rows.flatMap(row => [row.id, ...rowIds(row.lanes || [])])
}

function pane(snapshot: Snapshot) {
  const component = (name: string) => (props: unknown) => ({ name, props })
  return JSON.stringify(renderPane(
    { Box: component('Box'), Text: component('Text'), Button: component('Button'), Link: component('Link') },
    snapshot, new Set(), new Map(), 'project', false,
    { toggle: () => undefined, select: () => undefined, closeView: () => undefined, switchScope: () => undefined, close: () => undefined, bodyColumns: 70 },
  ))
}

it('L1 discovers five fresh liveness worktrees beyond a two-entry detail cap and sixty stale records', async () => {
  const f = fixture({ scanEntryCap: 2 })
  for (let i = 0; i < 60; i++) liveness(f, 'stale-' + i, null, false)
  const witnesses = Array.from({ length: 5 }, (_, i) => worktree(f, 'live-' + i))
  witnesses.forEach((wt, i) => liveness(f, 'fresh-' + i, wt, true, String(1234567890123456700n + BigInt(i))))
  const snapshot = await collect(f)
  expect(snapshot.rows.map(row => row.worktree).sort()).toEqual(witnesses.sort())
  // Every record was discovered; only its detail was cut, so this is a muted note, not a discovery warning.
  expect(snapshot.discovery).toBe('available')
  expect(snapshot.detailLimits.join(' ')).toContain('liveness detail cap reached')
})

it('L2 discovers four runners despite a three-entry scan cap and ten idle pids', async () => {
  const f = fixture({ scanEntryCap: 3 })
  for (let i = 0; i < 10; i++) pid(f, 100 + i, ['sleep', '30'])
  const witnesses = Array.from({ length: 4 }, (_, i) => worktree(f, 'runner-' + i, true))
  witnesses.forEach((wt, i) => pid(f, 200 + i, ['opencode', 'run', '--dir', wt], wt))
  const rows = (await collect(f)).rows.filter(row => row.label === 'Lane')
  expect(rows.map(row => row.worktree).sort()).toEqual(witnesses.sort())
})

it('L3 details all three process-only worktrees beyond both caps with running, queued and plain labels', async () => {
  const f = fixture({ scanEntryCap: 3, worktreeDetailCap: 2 })
  for (let i = 0; i < 20; i++) worktree(f, 'idle-' + i)
  const running = worktree(f, 'running'), waiting = worktree(f, 'waiting'), plain = worktree(f, 'plain')
  holder(f, running)
  pid(f, 700, ['node', 'wt-suite-lock.mjs', 'run'])
  mkdirSync(join(running, 'toolkit'))
  pid(f, 701, ['node', 'vitest', 'run'], join(running, 'toolkit'), 700)
  pid(f, 702, ['node', 'wt-suite-lock.mjs', 'run', '--', 'pnpm', 'test'], waiting)
  pid(f, 703, ['bash', '.lane/merge-chain.sh'], plain)
  pid(f, 704, ['sleep', '30'], plain, 703)
  const snapshot = await collect(f)
  expect(snapshot.rows).toHaveLength(3)
  expect(snapshot.rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ worktree: running, label: 'Tests running', elapsed: '59 min' }),
    expect.objectContaining({ worktree: waiting, label: 'Tests waiting in the queue' }),
    expect.objectContaining({ worktree: plain, label: 'Running in worktree', activity: 'bash .lane/merge-chain.sh' }),
  ]))
  expect(pane(snapshot)).toContain('Tests running')
  expect(pane(snapshot)).toContain('Tests waiting in the queue')
})

it('L4 omits another project suite holder and renders this project holder', async () => {
  const f = fixture()
  holder(f, join(f.root, 'other-project'))
  const other = await collect(f)
  expect(other.suiteLock.status).toBe('other-project')
  expect(pane(other)).not.toContain('Test suite ·')
  holder(f, worktree(f, 'ours'))
  const ours = await collect(f)
  expect(ours.suiteLock.status).toBe('running')
  expect(pane(ours)).toContain('Test suite ·')
})

it('L5 drops null-worktree liveness without a project tie', async () => {
  const f = fixture()
  liveness(f, 'untied', null)
  expect((await collect(f)).rows).toHaveLength(0)
})

it.each(['lifecycle', 'lane', 'spawn'])('L5 retains null-worktree liveness with a %s project tie', async (source) => {
  const f = fixture()
  const wt = worktree(f, 'tied')
  liveness(f, 'tied', null)
  if (source === 'lifecycle') writeFileSync(join(f.config.configDir, 'plugins', 'store', 'wt-lifecycle-hooks.json'), JSON.stringify({
    ['card.' + CARD]: { phase: 'tdd', at: NOW, worktree: wt },
  }))
  if (source === 'spawn') writeFileSync(join(f.config.configDir, 'plugins', 'data', 'spawn.jsonl'), JSON.stringify({
    t: 'spawn', name: 'worker', child: 'child', purpose: 'card:' + CARD, worktree: wt,
  }) + '\n')
  if (source === 'lane') {
    mkdirSync(join(wt, '.lane'))
    writeFileSync(join(wt, '.lane', 'route.json'), JSON.stringify({ cardId: CARD }))
    writeFileSync(join(wt, '.lane', 'runner-stdout.log'), 'lifecycle: accepted phase=tdd\n')
  }
  expect((await collect(f)).rows).toEqual([expect.objectContaining({ worktree: wt })])
})

it('L6 renders the count and meaning of the idle worktree cut', async () => {
  const f = fixture({ worktreeDetailCap: 2, scanEntryCap: 3 })
  for (let i = 0; i < 20; i++) worktree(f, 'idle-' + i)
  const snapshot = await collect(f)
  expect(snapshot.discovery).toBe('available')
  expect(snapshot.detailLimits).toContain('Idle worktrees not inspected: 18 of 20')
  expect(pane(snapshot)).toContain('Idle worktrees not inspected: 18 of 20')
  expect(pane(snapshot)).not.toContain('Some running work could not be listed')
})

it('L7 keeps non-Linux process discovery explicitly unavailable', async () => {
  const snapshot = await collect(fixture({ platform: 'darwin' }))
  expect(snapshot.collectors.processes.availability).toEqual({ status: 'unknown', reason: 'unavailable on this platform' })
})

it.each(['opencode', 'codex'])('L8 renders a %s runner without lane metadata with its model', async (runner) => {
  const f = fixture()
  const wt = worktree(f, 'no-brief')
  pid(f, 900, [runner, runner === 'codex' ? 'exec' : 'run', '--dir', wt, '--model', 'example/model'], wt)
  const snapshot = await collect(f)
  expect(snapshot.rows).toEqual([expect.objectContaining({ label: 'Lane', model: 'example/model', worktree: wt, project: 'project' })])
  expect(pane(snapshot)).toContain('example/model')
})

it('L9 ignores worktrees containing only bare interactive shells and deleted cwd targets', async () => {
  const f = fixture()
  for (const [i, shell] of ['bash', '-zsh', 'sh', 'fish'].entries()) pid(f, 800 + i, [shell], worktree(f, 'shell-' + i))
  pid(f, 850, ['node', 'test.js'], worktree(f, 'deleted') + ' (deleted)')
  expect((await collect(f)).rows).toHaveLength(0)
})

it('keeps shell commands live while ignoring login and interactive shell flags', async () => {
  const f = fixture()
  const active = worktree(f, 'command'), idle = worktree(f, 'interactive')
  pid(f, 901, ['bash', '-c', 'pnpm test'], active)
  pid(f, 902, ['-zsh', '-il'], idle)
  expect((await collect(f)).rows).toEqual([expect.objectContaining({ worktree: active })])
})

it('does not attach process-only work from another project to the scoped view', async () => {
  const f = fixture()
  const outside = join(f.root, 'other-project')
  mkdirSync(outside)
  pid(f, 903, ['node', 'test.js'], outside)
  expect((await collect(f)).rows).toHaveLength(0)
})

const idleCommands = [
  ['claude'], ['node', 'tsserver.js'], ['node', 'vitest', '--watch'],
  ['node', 'collector.js'], ['bash', '--rcfile', 'rc'], ['zsh', '--init-file', 'rc'],
  ['node', 'typescript-language-server'], ['eslint_d'], ['vscode-server'], ['code-server'],
  ['nvim'], ['vim'], ['emacs'], ['less', 'log'], ['more', 'log'], ['tmux'], ['screen'],
  ['pnpm', 'vite'], ['node', 'esbuild', '--service'], ['node', 'test.js', '-w'],
  ['codex', 'app-server'], ['python', '-m', 'http.server'], ['sleep', '30'],
  ['bash', '-l'], ['dash', '-i'], ['ksh', '--login'],
]
it.each(idleCommands.map(args => [args.join(' '), args] as const))('F1 excludes %s beside a live shell chain', async (_name, args) => {
  const f = fixture({ scanEntryCap: 2, worktreeDetailCap: 1 })
  const idle = worktree(f, 'parked'), active = worktree(f, 'active-chain')
  const number = args[1] === 'collector.js' ? 9900 : 910
  pid(f, number, [...args], idle)
  if (args[0] === 'claude') pid(f, 911, ['node', 'mcp-server.js'], idle, number)
  pid(f, 920, ['bash', '.lane/merge-chain.sh'], active)
  pid(f, 921, ['sleep', '30'], active, 920)
  expect((await collect(f)).rows).toEqual([expect.objectContaining({ worktree: active })])
})

it('F1 counts work a session or terminal host starts through a shell, never the host helpers', async () => {
  const f = fixture()
  const helper = worktree(f, 'helper-only'), tool = worktree(f, 'tool-shell'), term = worktree(f, 'terminal')
  pid(f, 940, ['claude'], f.root)
  pid(f, 941, ['node', 'mcp-server.js'], helper, 940)
  pid(f, 942, ['zsh', '-c', 'node --test'], tool, 940)
  pid(f, 943, ['node', '--test', 'a.test.mjs'], tool, 942)
  pid(f, 950, ['tmux'], f.root)
  pid(f, 951, ['bash'], term, 950)
  pid(f, 952, ['pnpm', 'test'], term, 951)
  pid(f, 953, ['sh', '-c', 'vitest run'], term, 952)
  pid(f, 954, ['node', 'vitest', 'run'], term, 953)
  const gate = worktree(f, 'named-gate')
  pid(f, 944, ['zsh', '-c', 'bash gate.sh'], f.root, 940)
  pid(f, 945, ['bash', 'gate.sh'], f.root, 944)
  pid(f, 946, ['node', 'scripts/claude-merge-test-gate.mjs'], gate, 945)
  pid(f, 947, ['node', '--test', 'b.test.mjs'], gate, 946)
  pid(f, 960, ['vscode-server'], f.root)
  pid(f, 961, ['node', 'extensionHost.js'], helper, 960)
  const shown = (await collect(f)).rows.map(row => row.worktree).filter(Boolean).sort()
  expect(shown).toEqual([gate, term, tool].sort())
})

it('F1 names a host or pager by its program, never by a data argument; a terminal shell counts', async () => {
  const f = fixture()
  const data = worktree(f, 'data-arg'), term = worktree(f, 'terminal-job')
  pid(f, 990, ['node', 'task.js', 'tmux'], data)
  pid(f, 991, ['node', 'task.js', 'less'], data)
  pid(f, 992, ['tmux'], f.root); pid(f, 993, ['bash'], f.root, 992)
  pid(f, 994, ['python', 'job.py'], term, 993)
  const shown = (await collect(f)).rows.map(row => row.worktree).filter(Boolean).sort()
  expect(shown).toEqual([data, term].sort())
})

it('F1 reads watch mode from argument tokens, never from text inside a shell script', async () => {
  const f = fixture()
  const scripted = worktree(f, 'scripted'), watching = worktree(f, 'watching')
  pid(f, 980, ['bash', '-c', 'vitest run --watch=false && grep -w ok out.log'], scripted)
  pid(f, 981, ['node', 'vitest', '--watch'], watching)
  const shown = (await collect(f)).rows.map(row => row.worktree).filter(Boolean).sort()
  expect(shown).toEqual([scripted])
})

it('F1 keeps a chain root whose ancestors are a claimed service or init', async () => {
  const f = fixture()
  const served = worktree(f, 'served'), detached = worktree(f, 'detached')
  pid(f, 970, ['python', '-m', 'http.server'], f.root)
  pid(f, 971, ['bash', 'run.sh'], served, 970)
  pid(f, 1, ['init'], f.root, 0)
  pid(f, 9900, ['node', 'collector.js'], f.root, 1)
  pid(f, 972, ['bash', '.lane/merge-chain.sh'], detached, 1)
  const shown = (await collect(f)).rows.map(row => row.worktree).filter(Boolean).sort()
  expect(shown).toEqual([detached, served].sort())
})

it('F1 excludes collector ancestors and claimed services even below a live chain root', async () => {
  const f = fixture()
  const ancestor = worktree(f, 'ancestor'), active = worktree(f, 'active'), service = worktree(f, 'service')
  pid(f, 930, ['bash', 'collect.sh'], ancestor)
  pid(f, 9900, ['node', 'collector.js'], ancestor, 930)
  pid(f, 931, ['bash', 'test.sh'], active)
  pid(f, 932, ['python', '-m', 'http.server'], service, 931)
  expect((await collect(f)).rows).toEqual([expect.objectContaining({ worktree: active })])
})

it('F2 renders idle detail cuts muted without a Linux discovery claim off Linux', async () => {
  const f = fixture({ platform: 'darwin', worktreeDetailCap: 1 })
  for (let i = 0; i < 5; i++) worktree(f, 'idle-' + i)
  const snapshot = await collect(f), rendered = pane(snapshot)
  expect(snapshot.discovery).toBe('available')
  expect(snapshot.detailLimits).toEqual(['Idle worktrees not inspected: 4 of 5'])
  expect(rendered).toMatch(/"children":\["Idle worktrees not inspected: 4 of 5"\],"color":"#b8b8b8"/)
  expect(rendered).not.toContain('every worktree with a live process or record was')
  expect(rendered).not.toContain('Some running work could not be listed')
})

it.each(['exited', 'stale'])('F3 does not let an old %s lane hide a live test chain', async state => {
  const f = fixture(), wt = worktree(f, 'old-lane', true)
  writeFileSync(join(wt, '.lane', 'run.log'), state === 'exited' ? 'working\nEXIT=0\n' : 'working\n')
  for (const name of ['brief.md', 'run.log']) utimesSync(join(wt, '.lane', name), new Date('2026-09-11'), new Date('2026-09-11'))
  writeFileSync(join(wt, 'test-output.log'), 'fresh test output\n')
  pid(f, 940, ['bash', '.lane/merge-chain.sh'], wt)
  pid(f, 941, ['sleep', '30'], wt, 940)
  const snapshot = await collect(f)
  expect(snapshot.rows).toEqual([expect.objectContaining({ worktree: wt, label: 'Running in worktree', activity: 'bash .lane/merge-chain.sh' })])
})

it('F3 counts nested card lanes as already represented', async () => {
  const f = fixture(), wt = worktree(f, 'nested')
  liveness(f, 'card', wt)
  mkdirSync(join(wt, '.lane'))
  writeFileSync(join(wt, '.lane', 'route.json'), JSON.stringify({ cardId: CARD }))
  writeFileSync(join(wt, '.lane', 'runner-stdout.log'), 'lifecycle: accepted phase=tdd\n')
  pid(f, 945, ['opencode', 'run', '--dir', wt], wt)
  const snapshot = await collect(f)
  expect(snapshot.rows).toHaveLength(1)
  expect(rowIds(snapshot.rows)).not.toContain('worktree:' + wt)
  expect(rowIds(snapshot.rows)).toContain('lane:' + wt)
})

it('F4 attributes two worktree rows after an unknown-project card to the scoped project', async () => {
  const f = fixture()
  writeFileSync(join(f.config.configDir, 'plugins', 'store', 'wt-lifecycle-hooks.json'), JSON.stringify({ ['card.' + CARD]: { phase: 'tdd', at: NOW } }))
  for (let i = 0; i < 2; i++) pid(f, 950 + i, ['bash', 'test.sh'], worktree(f, 'visible-chain-' + i))
  const snapshot = await collect(f)
  expect(snapshot.rows.filter(row => row.worktree)).toHaveLength(2)
  expect(snapshot.rows.filter(row => row.project === 'project')).toHaveLength(2)
  expect(pane(snapshot)).toContain('visible-chain-0')
  expect(pane(snapshot)).toContain('visible-chain-1')
})

it('F5 redacts both argument secrets and URL credentials from snapshot and pane', async () => {
  const f = fixture(), wt = worktree(f, 'redacted')
  pid(f, 960, ['node', 'test.js', '--token=abc123secret', 'https://user:pw@host/x'], wt)
  const snapshot = await collect(f)
  expect(snapshot.rows).toHaveLength(1)
  for (const output of [JSON.stringify(snapshot), pane(snapshot)]) {
    expect(output).not.toContain('abc123secret')
    expect(output).not.toContain('user:pw')
  }
})

it('F5 redacts secrets the joined-string form leaked: query, quoted, header, spaced and prefixed flags', () => {
  const cases: string[][] = [
    ['curl', 'https://u:p@host/x?token=QSECRET1&page=2'],
    ['node', 't.js', '--url=https://u:USECRET2@host/x'],
    ['curl', '-H', 'Authorization: Bearer HSECRET3'],
    ['node', 't.js', '--password', 'two word PSECRET4'],
    ['node', 't.js', '--access-token', 'ASECRET5'],
    ['node', 't.js', '--client-secret=CSECRET6'],
  ]
  const outputs = cases.map(argv => redactCommand(argv))
  for (const [i, secret] of ['QSECRET1', 'USECRET2', 'HSECRET3', 'PSECRET4', 'ASECRET5', 'CSECRET6'].entries()) {
    expect(outputs[i]).not.toContain(secret)
  }
  expect(outputs[0]).toContain('page=2')
  expect(redactCommand(['node', 'test.js', 'run'])).toBe('node test.js run')
})

it('F6 recognizes two suite-lock clients by configured script names', async () => {
  const f = fixture({ layout: { ...WORKFLOW_TOOLBOX_LAYOUT, scripts: { ...WORKFLOW_TOOLBOX_LAYOUT.scripts, suiteLock: ['custom-lock.mjs', 'custom-lock'] } } })
  for (const [i, script] of ['custom-lock.mjs', 'custom-lock'].entries()) pid(f, 970 + i, ['node', script, 'run'], worktree(f, 'queued-' + i))
  const snapshot = await collect(f)
  expect(snapshot.rows).toHaveLength(2)
  expect(snapshot.rows.filter(row => row.label === 'Tests waiting in the queue')).toHaveLength(2)
})

it('F7 discovers five priority records while walking and git-probing at most two worktrees live-first', async () => {
  const f = fixture({ worktreeDetailCap: 2 }), reads: Reads = { walks: [], git: [] }
  for (let i = 0; i < 5; i++) {
    const wt = worktree(f, 'record-' + i)
    liveness(f, 'fresh-' + i, wt, true, String(1234567890123456700n + BigInt(i)))
    if (i >= 3) pid(f, 980 + i, ['node', 'test.js'], wt)
  }
  const snapshot = await collect(f, reads)
  expect(snapshot.rows).toHaveLength(5)
  expect(reads.walks.length).toBeLessThanOrEqual(2)
  expect(reads.git.length).toBeLessThanOrEqual(2)
  expect(reads.walks.map(file => basename(file)).sort()).toEqual(['record-3', 'record-4'])
  expect(snapshot.detailLimits).toContain('Priority worktree detail not inspected: 3 of 5')
})

function aliasRoot(context: { skip: (reason: string) => never }) {
  const root = canonical(mkdtempSync(join(tmpdir(), 'wir-alias-')))
  roots.push(root)
  const real = join(root, 'real'), alias = join(root, 'alias'), other = join(root, 'other')
  mkdirSync(real)
  try { symlinkSync(real, alias, 'dir'); symlinkSync(real, other, 'dir') }
  catch (error) {
    if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code || '')) {
      context.skip('Directory symlink creation is not permitted on this Windows host')
    }
    throw error
  }
  return { real, alias, other }
}

it('canonicalizes a fixture created beneath a directory symlink', async context => {
  const { real, alias } = aliasRoot(context)
  const f = fixture({}, alias), wt = worktree(f, 'live')
  expect(f.root).toBe(join(real, basename(f.root)))
  liveness(f, 'live', wt)
  expect((await collect(f)).rows.map(row => row.worktree)).toEqual([wt])
})

it('matches aliased liveness, lifecycle, spawn and lane keys while preserving configured sources', async context => {
  const { alias, other } = aliasRoot(context)
  const f = fixture({}, alias), wt = worktree(f, 'nested')
  const input = join(alias, basename(f.root)), alternate = join(other, basename(f.root))
  f.config.configDir = join(input, 'config'); f.config.livenessDir = join(input, 'liveness')
  f.config.suiteRoot = join(input, 'project', 'suite')
  liveness(f, 'live', join(alternate, 'project', 'suite', 'worktrees', 'nested'))
  const lifecycleFile = join(f.config.configDir, 'plugins', 'store', 'wt-lifecycle-hooks.json')
  writeFileSync(lifecycleFile, JSON.stringify({ ['card.' + CARD]: { phase: 'tdd', at: NOW, worktree: wt } }))
  writeFileSync(join(f.config.configDir, 'plugins', 'data', 'spawn.jsonl'), JSON.stringify({
    t: 'spawn', name: 'worker', child: 'child', purpose: 'card:' + CARD, worktree: wt,
  }) + '\n')
  mkdirSync(join(wt, '.lane'))
  writeFileSync(join(wt, '.lane', 'route.json'), JSON.stringify({ cardId: CARD }))
  writeFileSync(join(wt, '.lane', 'runner-stdout.log'), 'lifecycle: accepted phase=tdd\n')
  pid(f, 945, ['opencode', 'run', '--dir', wt], wt)
  const snapshot = await collect(f)
  expect(snapshot.rows).toHaveLength(1)
  expect(snapshot.rows[0]).toMatchObject({ worktree: wt, lanes: [{ id: 'lane:' + wt, worktree: wt }],
    sources: { liveness: join(f.config.livenessDir, 'live.json'), lifecycle: lifecycleFile } })
  expect(rowIds(snapshot.rows)).not.toContain('worktree:' + wt)
})

it('discovers a process cwd through an alias different from the configured root', async context => {
  const { alias, other } = aliasRoot(context)
  const f = fixture({}, alias), wt = worktree(f, 'process')
  f.config.suiteRoot = join(alias, basename(f.root), 'project', 'suite')
  pid(f, 920, ['bash', 'test.sh'], join(other, basename(f.root), 'project', 'suite', 'worktrees', 'process'))
  expect((await collect(f)).rows).toEqual([expect.objectContaining({ id: 'worktree:' + wt, worktree: wt })])
})

it('reports the suite-lock cwd canonically when its record uses an alias', async context => {
  const { alias } = aliasRoot(context)
  const f = fixture({}, alias), wt = worktree(f, 'holder')
  holder(f, join(alias, basename(f.root), 'project', 'suite', 'worktrees', 'holder'))
  expect((await collect(f)).suiteLock).toMatchObject({ status: 'running', worktree: wt })
})

it('compares parsed lane ids containing Windows path separators', () => {
  const wt = win32.join('C:\\Users', 'Example', 'worktrees', 'nested')
  const rows = JSON.parse(JSON.stringify([{ id: CARD, lanes: [{ id: 'lane:' + wt }] }])) as Row[]
  expect(rowIds(rows)).toContain('lane:' + wt)
  expect(rowIds(rows)).not.toContain('worktree:' + wt)
})

it('records Windows worktree walks with the native separator and excludes sibling prefixes', () => {
  const root = win32.join('C:\\Users', 'Example', 'worktrees')
  expect(worktreeRead(win32.join(root, 'record-3'), root, win32.sep)).toBe(true)
  expect(worktreeRead(root + '-other\\record-3', root, win32.sep)).toBe(false)
})

it('uses native canonical identities when plain realpath preserves a directory alias', async context => {
  const { alias } = aliasRoot(context)
  const f = fixture({}, alias), wt = worktree(f, 'native')
  const input = join(alias, basename(f.root))
  f.config.suiteRoot = join(input, 'project', 'suite')
  const lexical = Object.assign((file: string) => resolve(file), { native: fs.realpathSync.native }) as typeof fs.realpathSync
  liveness(f, 'live', join(input, 'project', 'suite', 'worktrees', 'native'))
  pid(f, 945, ['opencode', 'run', '--dir', wt], wt)
  const snapshot = await collect(f, undefined, { realpathSync: lexical })
  expect(snapshot.rows).toHaveLength(1)
  expect(snapshot.rows[0]?.worktree).toBe(wt)
  expect(snapshot.detailLimits).not.toContain('Idle worktrees not inspected: 1 of 1')
})

it.for(['canonical', 'alias'])('matches a durable lane pid with a %s worktree argument', async (spelling, context) => {
  expect(context).toHaveProperty('skip', expect.any(Function))
  const { alias } = aliasRoot(context)
  const f = fixture({}, alias), wt = worktree(f, 'durable', true)
  const argument = spelling === 'alias' ? join(alias, basename(f.root), 'project', 'suite', 'worktrees', 'durable') : wt
  mkdirSync(join(wt, '.host'))
  writeFileSync(join(wt, '.host', 'pid'), '900')
  for (const file of [join(wt, '.host', 'pid'), join(wt, '.lane', 'brief.md'), join(wt, '.lane', 'run.log')]) {
    utimesSync(file, new Date('2026-09-11'), new Date('2026-09-11'))
  }
  pid(f, 900, ['opencode', 'resume', '--dir=' + argument])
  expect((await collect(f)).rows).toEqual([expect.objectContaining({ id: 'lane:' + wt, worktree: wt })])
})

it.for(['', '\u001b[31m\u0007'])('preserves holder evidence when its project worktree has been deleted with suffix %j', async suffix => {
  const f = fixture(), wt = worktree(f, 'deleted-holder')
  holder(f, wt + suffix)
  rmSync(wt, { recursive: true })
  expect((await collect(f)).suiteLock).toMatchObject({
    status: 'running', worktree: wt + (suffix ? ' ' : ''), pid: 700, command: 'node wt-suite-lock.mjs run -- pnpm test', startedAt: new Date(NOW).toISOString(),
  })
})

it('discovers a lexical worktree symlink into an admitted extra root', async context => {
  const { real, alias } = aliasRoot(context)
  const f = fixture({ extraRoots: [real] })
  mkdirSync(join(real, 'subdir'))
  symlinkSync(alias, join(f.config.suiteRoot, 'worktrees', 'link'), 'junction')
  pid(f, 920, ['bash', 'test.sh'], join(f.config.suiteRoot, 'worktrees', 'link', 'subdir'))
  expect((await collect(f)).rows).toEqual([expect.objectContaining({ id: 'worktree:' + real, worktree: real })])
})

function directorySymlink(target: string, link: string, context: { skip: (reason: string) => never }) {
  try { symlinkSync(target, link, 'dir') }
  catch (error) {
    if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code || '')) {
      context.skip('Directory symlink creation is not permitted on this Windows host')
    }
    throw error
  }
}

function staleLane(f: Fixture, name: string) {
  const wt = worktree(f, name, true)
  for (const file of ['brief.md', 'run.log']) {
    utimesSync(join(wt, '.lane', file), new Date('2026-09-11'), new Date('2026-09-11'))
  }
  return wt
}

it('rejects a runner argument naming a missing worktree descendant', async () => {
  const f = fixture(), wt = staleLane(f, 'A')
  pid(f, 920, ['opencode', 'run', '--dir', join(wt, 'missing')])
  expect((await collect(f)).rows).toEqual([])
})

it('rejects a runner argument escaping every admitted root through a nested symlink', async context => {
  const f = fixture(), wt = staleLane(f, 'A'), outside = join(f.root, 'outside')
  mkdirSync(outside)
  const candidate = join(wt, 'escape')
  directorySymlink(outside, candidate, context)
  pid(f, 920, ['opencode', 'run', '--dir', candidate])
  expect((await collect(f)).rows).toEqual([])
})

it('does not attribute a runner argument whose nested symlink lands in an admitted extra root', async context => {
  const extra = join(fixture().root, 'extra-root')
  mkdirSync(extra)
  const f = fixture({ extraRoots: [extra] }), wt = staleLane(f, 'A')
  const candidate = join(wt, 'to-extra')
  directorySymlink(extra, candidate, context)
  pid(f, 920, ['opencode', 'run', '--dir', candidate])
  expect((await collect(f)).rows).toEqual([])
})

it('attributes a runner argument through a top-level link to the worktree holding its target', async context => {
  const f = fixture(), b = staleLane(f, 'B')
  mkdirSync(join(b, 'sub'))
  const candidate = join(f.config.suiteRoot, 'worktrees', 'link')
  directorySymlink(join(b, 'sub'), candidate, context)
  pid(f, 920, ['opencode', 'run', '--dir', candidate])
  expect((await collect(f)).rows).toEqual([expect.objectContaining({ id: 'lane:' + b, worktree: b })])
})

it('attributes a runner argument crossing a nested symlink to the canonical worktree', async context => {
  const f = fixture(), a = staleLane(f, 'A'), b = staleLane(f, 'B')
  const candidate = join(a, 'to-B')
  directorySymlink(b, candidate, context)
  pid(f, 920, ['opencode', 'run', '--dir', candidate])
  expect((await collect(f)).rows).toEqual([expect.objectContaining({ id: 'lane:' + b, worktree: b })])
})

it('falls back to plain realpath when native resolution throws', async () => {
  const f = fixture(), wt = worktree(f, 'fallback', true)
  mkdirSync(join(wt, '.host'))
  writeFileSync(join(wt, '.host', 'pid'), '900')
  for (const file of ['.host/pid', '.lane/brief.md', '.lane/run.log']) {
    utimesSync(join(wt, file), new Date('2026-09-11'), new Date('2026-09-11'))
  }
  pid(f, 900, ['opencode', 'resume', '--dir=' + wt])
  const plain = vi.fn((file: fs.PathLike) => fs.realpathSync(file))
  const realpathSync = Object.assign(plain, { native: () => { throw new Error('native unavailable') } }) as unknown as typeof fs.realpathSync
  const snapshot = await collect(f, undefined, { realpathSync })
  expect(snapshot.rows).toEqual([expect.objectContaining({ id: 'lane:' + wt, worktree: wt })])
  expect(plain).toHaveBeenCalledWith(wt)
})

it('does not resolve absolute data operands of an unrecognized durable pid', async () => {
  const f = fixture(), wt = worktree(f, 'unrecognized', true), operand = join(f.root, 'data')
  mkdirSync(operand)
  mkdirSync(join(wt, '.host'))
  writeFileSync(join(wt, '.host', 'pid'), '900')
  pid(f, 900, ['cat', operand])
  const calls: string[] = []
  const native = (file: fs.PathLike) => {
    if (new Error().stack?.includes('worktreeArgumentMatches')) calls.push(String(file))
    return fs.realpathSync.native(file)
  }
  const realpathSync = Object.assign(fs.realpathSync.bind(fs), { native }) as typeof fs.realpathSync
  await collect(f, undefined, { realpathSync })
  expect(calls).toHaveLength(0)
})

it.each([
  ['# Heading', '<h1>Heading</h1>'], ['######\tTitle', '<h6>Title</h6>'], ['####### Title', '<p>####### Title</p>'],
  ['#Title', '<p>#Title</p>'], ['# ', '<p>#</p>'], ['#  ', '<h1> </h1>'], ['# \t Title  ', '<h1>Title  </h1>'],
  ['  - item', '<ul><li>item</li></ul>'], ['+  item', '<ul><li> item</li></ul>'], ['*\titem', '<p>*\titem</p>'],
  ['12)\t item', '<ol><li>item</li></ol>'], ['1. ', '<p>1.</p>'], ['1.  ', '<ol><li> </li></ol>'],
  ['1)\t  item  ', '<ol><li>item  </li></ol>'], ['1)item', '<p>1)item</p>'],
])('preserves markdown heading and list parsing for %j', (input, html) => {
  expect(markdownToHtml(input)).toBe(html)
})

it('flushes consecutive markdown paragraphs and lists without retaining previous blocks', () => {
  expect(markdownToHtml('first\n\nsecond\n\n- a\n\n- b\n\nlast')).toBe(
    '<p>first</p>\n<p>second</p>\n<ul><li>a</li></ul>\n<ul><li>b</li></ul>\n<p>last</p>',
  )
})

it.each([
  ['/suite///', 'https://example.test///', '/suite/a b.md', 'https://example.test/a%20b.md'],
  ['/suite', 'https://example.test', '/suite-other/a.md', null],
  ['/', 'https://example.test', '/a.md', null],
  ['/suite', 'https://example.test/', '/suite', 'https://example.test/'],
  ['C:\\suite\\', 'https://example.test//', 'C:\\suite\\a.md', 'https://example.test/a.md'],
])('preserves artifact root and link suffix parsing for %j', (root, base, file, href) => {
  expect(detectArtifactUrl(file, 'linux', {}, base, root)).toBe(href)
})

it('handles long adversarial artifact suffixes and markdown whitespace quickly', () => {
  vi.useRealTimers() // Measuring parser runtime is the dependency this performance regression exercises.
  const slashes = '/'.repeat(40_000), spaces = ' '.repeat(40_000)
  const started = process.hrtime.bigint()
  expect(detectArtifactUrl('/suite/a', 'linux', {}, 'https://example.test' + slashes, '/suite' + slashes)).toBe('https://example.test/a')
  const root = '/suite' + slashes + 'x', base = 'https://example.test' + slashes + 'x'
  expect(detectArtifactUrl(root + '/a', 'linux', {}, base, root)).toBe(base + '/a')
  expect(markdownToHtml('#' + spaces)).toBe('<h1> </h1>')
  expect(markdownToHtml('1.' + spaces)).toBe('<ol><li> </li></ol>')
  expect(markdownToHtml('#' + spaces + '\u2028')).toBe('<p>#</p>')
  expect(markdownToHtml('1.' + spaces + '\u2028')).toBe('<p>1.</p>')
  expect(Number(process.hrtime.bigint() - started) / 1e6).toBeLessThan(500)
})
