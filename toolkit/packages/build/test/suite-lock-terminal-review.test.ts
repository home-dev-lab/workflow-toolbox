import * as fs from 'node:fs'
import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { suiteLockPrivateHost } from './helpers/suite-lock-private-host.js'

type Case = (root: string, spawn: (command: string, args: string[], options: object) => object) => Promise<void>
const root = fs.mkdtempSync(join(tmpdir(), 'wt-terminal-host-'))
let host: ReturnType<typeof suiteLockPrivateHost>
let terminalReviewCases: Record<string, Case>
beforeAll(() => {
  host = suiteLockPrivateHost(root)
  Object.assign(host.globals, { fixtureLoad: (name: string) => host.load(name) })
  const file = resolve(import.meta.dirname, 'suite-lock-terminal-review-cases.mjs')
  host.sources.set(file, fs.readFileSync(file, 'utf8')
    .replace('const load = (name) => import(new URL(name, bin).href)', 'const load = (name) => fixtureLoad(name)')
    .replaceAll('await load(', 'load('))
  ;({ terminalReviewCases } = host.load(file))
  host.childProcess.spawn = (command: unknown, args: unknown, options: unknown) => {
    expect(String(command)).toMatch(/nonexistent-executable$/)
    expect(args).toEqual([])
    expect(options).toMatchObject({ stdio: 'inherit', shell: false })
    const child = Object.assign(new EventEmitter(), { pid: 4343, kill() {} })
    queueMicrotask(() => child.emit('error', Object.assign(new Error('not found'), { code: 'ENOENT' })))
    return child
  }
})
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

const names = [
  '1 normal release preserves handover', '1 busy release retains holder at bound',
  '2 operator-first ticket recovery', '2 busy ticket reaper restores claim',
  '2 ticket reaper waits for holder aside', '3 live old recovery claim',
  '5 afterPublish failure releases', '5 ticket cleanup failure releases',
  '5 published admission failure releases', '5 transient post-publication failure releases',
  '5 static post-publication failure releases', '5 hand-back failure releases published lease',
  '5 hand-back retry uses a fresh lease', '6 ticket journal identity', '6 holder journal identity',
  '7 spawn error removes signal handlers', '8 recorded signal wins over yield',
  '8 park wait keeps first signal exit', 'T1 cleanup preserves journal bytes',
  'T2 terminal helper reads both generations', 'quality park refactor preserves 16 execution cases',
]
for (const name of names) {
  it(name, async () => {
    const directory = fs.mkdtempSync(join(root, 'case-'))
    expect(Object.keys(terminalReviewCases)).toEqual(names)
    try { await terminalReviewCases[name]!(directory, replacementHolder(directory)) }
    finally { fs.rmSync(directory, { recursive: true, force: true }) }
  })
}

// Node on Windows reports no owner uid and mode 0o666, whatever mode a directory was created with.
const windowsStats = (info: fs.Stats | undefined) => info && Object.assign(Object.create(Object.getPrototypeOf(info) as object) as fs.Stats,
  info, { uid: 0, gid: 0, mode: (info.mode & ~0o777) | 0o666 })
type Stat = (file: fs.PathLike, options?: fs.StatOptions) => fs.Stats | fs.BigIntStats | undefined
const windowsShaped = (real: Stat) => (file: fs.PathLike, options?: fs.StatOptions) => windowsStats(real(file, options) as fs.Stats | undefined)
const windowsFiles = { ...fs, statSync: windowsShaped(fs.statSync), lstatSync: windowsShaped(fs.lstatSync) } as typeof fs

// The host claims `platform: 'linux'` over a real filesystem; its POSIX mode overlay keeps that claim true on
// Windows. A raw stat in the overlay's place refuses every park directory there, as case 8 did on the Windows CI.
it('a park directory validates over Windows-shaped stats through the POSIX overlay, and only through it', () => {
  const directory = fs.mkdtempSync(join(root, 'windows-')), park = join(directory, 'park')
  fs.mkdirSync(park, { mode: 0o700 }); fs.writeFileSync(join(park, 'key'), 'k'.repeat(32), { mode: 0o600 })
  const validate = (raw: boolean) => {
    const windows = suiteLockPrivateHost(directory, { files: windowsFiles })
    if (raw) Object.assign(windows.files, { statSync: windowsFiles.statSync, lstatSync: windowsFiles.lstatSync })
    return () => windows.load('lib/host/suite-lock-park-files.mjs').validateParkDirectory(park, 4242)
  }
  try {
    expect(validate(false)()).toMatchObject({ directory: park })
    expect(validate(true)).toThrow('--park-dir must be owned by the caller with mode 0700')
  } finally { fs.rmSync(directory, { recursive: true, force: true }) }
})

function replacementHolder(directory: string) {
  return (command: string, args: string[], options: object) => {
    expect(command).toBe('/node'); expect(args.slice(0, 2)).toEqual(['--input-type=module', '-e'])
    expect(options).toEqual({ encoding: 'utf8' })
    const holder = { pid: 4343, leaseId: 'replacement-B', argv: ['B'], startedAt: '2023-11-14T22:13:20.000Z',
      journal: { root: directory, leaseId: 'replacement-B', ticket: 2, kind: 'exclusive' } }
    fs.mkdirSync(join(directory, 'lock.d'))
    fs.writeFileSync(join(directory, 'lock.d/holder.json'), JSON.stringify(holder))
    return { status: 0, stderr: '', stdout: JSON.stringify({ root: directory, lockDir: join(directory, 'lock.d'), holder, journal: { base: holder.journal } }) }
  }
}
