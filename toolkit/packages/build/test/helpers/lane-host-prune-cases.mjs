import assert from 'node:assert/strict'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const NOW = 2_000_000_000_000
const OLD = new Date(NOW - 3 * 86400_000)
const NAME = 'a'.repeat(32)

function age(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name)
    if (entry.isDirectory()) age(file)
    if (!entry.isSymbolicLink()) utimesSync(file, OLD, OLD)
  }
  utimesSync(dir, OLD, OLD)
}

function fixture() {
  const temporary = mkdtempSync(path.join(tmpdir(), 'lane-prune-'))
  const root = path.join(temporary, 'state')
  const host = path.join(root, NAME)
  const slot = path.join(host, 'supervision')
  mkdirSync(slot, { recursive: true, mode: 0o700 })
  const gone = path.join(temporary, 'gone-worktree')
  const record = { workerPid: 123, workerStartTime: 456, childPid: 124, childStartTime: 457, exitedAt: OLD.toISOString(), worktree: gone }
  writeFileSync(path.join(slot, 'current.json'), JSON.stringify({ runId: '1-2' }))
  writeFileSync(path.join(slot, '1-2.json'), JSON.stringify(record))
  writeFileSync(path.join(host, 'worktree'), `${gone}\n`)
  age(host)
  return { temporary, root, host, slot, record, gone, marker: path.join(host, 'worktree'), unlock: [] }
}

export const pruneCases = [
  ['archives old gone workers', () => {}, 'removable'],
  ['keeps live worker', () => {}, 'live', (identity) => identity.pid === 123 ? 'live' : 'gone'],
  ['keeps unknown identity', () => {}, 'unknown identity', () => 'unknown'],
  ['keeps recent nested file', (f) => utimesSync(path.join(f.slot, '1-2.json'), new Date(NOW), new Date(NOW)), 'too recent'],
  ['keeps unreadable slot', (f) => chmodSync(f.slot, 0), 'unreadable'],
  ['keeps escaping symlink', (f) => { symlinkSync(f.temporary, path.join(f.host, 'escape'), 'junction'); age(f.host) }, 'unreadable'],
  ['keeps unsupervised host', (f) => { rmSync(f.slot, { recursive: true }); age(f.host) }, 'unsupervised'],
  ['keeps missing pointer target', (f) => { rmSync(path.join(f.slot, '1-2.json')); age(f.host) }, 'unknown identity'],
  ['keeps malformed record', (f) => { writeFileSync(path.join(f.slot, '1-2.json'), '{'); age(f.host) }, 'unknown identity'],
  ['keeps missing start time', (f) => { delete f.record.workerStartTime; writeFileSync(path.join(f.slot, '1-2.json'), JSON.stringify(f.record)); age(f.host) }, 'unknown identity'],
  ['keeps recently settled record despite old mtimes', (f) => { f.record.exitedAt = new Date(NOW).toISOString(); writeFileSync(path.join(f.slot, '1-2.json'), JSON.stringify(f.record)); age(f.host) }, 'too recent'],
  ['keeps live child', () => {}, 'live', (identity) => identity.pid === 124 ? 'live' : 'gone'],
  ['keeps live historical record', (f) => { writeFileSync(path.join(f.slot, '2-3.json'), JSON.stringify({ workerPid: 125, workerStartTime: 458 })); age(f.host) }, 'live', (identity) => identity.pid === 125 ? 'live' : 'gone'],
  ['keeps unknown secondary slot', (f) => { mkdirSync(path.join(f.host, 'supervision-other')); age(f.host) }, 'unknown identity'],
  ['keeps throwing identity provider', () => {}, 'unknown identity', () => { throw new Error('probe unavailable') }],
  ['keeps recent host directory', (f) => utimesSync(f.host, new Date(NOW), new Date(NOW)), 'too recent'],
  ['keeps recent supervision directory', (f) => utimesSync(f.slot, new Date(NOW), new Date(NOW)), 'too recent'],
  ['keeps recent arbitrary descendant', (f) => { mkdirSync(path.join(f.host, 'nested')); writeFileSync(path.join(f.host, 'nested', 'activity'), 'new'); age(f.host); utimesSync(path.join(f.host, 'nested', 'activity'), new Date(NOW), new Date(NOW)) }, 'too recent'],
].filter(([label]) => process.platform !== 'win32' || label !== 'keeps unreadable slot')

const bump = (f, change) => { change(f); age(f.host) }
const setRecord = (f, change) => { change(f.record); writeFileSync(path.join(f.slot, '1-2.json'), JSON.stringify(f.record)) }
const lockCase = (name) => [`keeps a slot holding ${name}`, (f) => bump(f, () => { mkdirSync(path.join(f.slot, name)); writeFileSync(path.join(f.slot, name, 'owner.json'), '{}') }), 'unknown identity']

export const guardPruneCases = [
  ['keeps a host whose marker worktree still exists', (f) => mkdirSync(f.gone), 'worktree present'],
  ['keeps a host whose record worktree still exists', (f) => bump(f, () => { rmSync(f.marker); mkdirSync(f.gone) }), 'worktree present'],
  ['keeps a host when the worktree path cannot be inspected', (f) => bump(f, () => {
    const locked = path.join(f.temporary, 'locked')
    mkdirSync(locked)
    chmodSync(locked, 0)
    f.unlock.push(locked)
    writeFileSync(f.marker, `${path.join(locked, 'wt')}\n`)
    setRecord(f, (record) => { record.worktree = path.join(locked, 'wt') })
  }), 'worktree present'],
  ['keeps a host with no known worktree', (f) => bump(f, () => { rmSync(f.marker); setRecord(f, (record) => { delete record.worktree }) }), 'unknown identity'],
  ['keeps a host whose marker and record disagree', (f) => bump(f, () => writeFileSync(f.marker, `${f.gone}-other\n`)), 'unknown identity'],
  ['keeps a host with a marker lacking its newline', (f) => bump(f, () => writeFileSync(f.marker, f.gone)), 'unknown identity'],
  ['never trims a worktree path ending in a space', (f) => bump(f, () => { writeFileSync(f.marker, `${f.gone} \n`); setRecord(f, (record) => { record.worktree = `${f.gone} ` }) }), 'removable'],
  ['keeps a slot holding an unexpected record file', (f) => bump(f, () => writeFileSync(path.join(f.slot, 'other-run.json'), JSON.stringify({ workerPid: 125, workerStartTime: 458, worktree: f.gone }))), 'unknown identity'],
  ['archives a slot holding a decision file', (f) => bump(f, () => writeFileSync(path.join(f.slot, '1-2.decision.json'), '{}')), 'removable'],
  lockCase('launch.lock'),
  lockCase('launch.lock.recovery'),
  ['keeps a child start time without a child pid', (f) => bump(f, () => setRecord(f, (record) => { delete record.childPid })), 'unknown identity'],
  ['keeps a non-directory slot entry', (f) => bump(f, () => writeFileSync(path.join(f.host, 'supervision-damaged'), 'x')), 'unknown identity'],
  ['keeps a host holding a file over 64 MiB', (f) => bump(f, () => { const big = path.join(f.host, 'big'); writeFileSync(big, ''); truncateSync(big, 64 * 1024 * 1024 + 1) }), 'unreadable'],
].filter(([label]) => process.platform !== 'win32' || !/cannot be inspected/.test(label))

export const edgePruneCases = [
  ['keeps nonstring current pointer', (f) => { writeFileSync(path.join(f.slot, 'current.json'), JSON.stringify({ runId: ['1-2'] })); age(f.host) }, 'unknown identity'],
  ['keeps whitespace current pointer', (f) => { writeFileSync(path.join(f.slot, 'current.json'), JSON.stringify({ runId: '1-2\n' })); writeFileSync(path.join(f.slot, '1-2\n.json'), JSON.stringify(f.record)); age(f.host) }, 'unknown identity'],
  ['checks every supervision-prefixed slot', (f) => {
    const slot = path.join(f.host, 'supervision-other\nslot')
    mkdirSync(slot)
    writeFileSync(path.join(slot, 'current.json'), JSON.stringify({ runId: '1-2' }))
    writeFileSync(path.join(slot, '1-2.json'), JSON.stringify({ workerPid: 125, workerStartTime: 458 }))
    age(f.host)
  }, 'live', (identity) => identity.pid === 125 ? 'live' : 'gone'],
].filter(([label]) => process.platform !== 'win32' || label === 'keeps nonstring current pointer')

export function runPruneCase(prune, [label, change, expected, probe = () => 'gone']) {
  const f = fixture()
  try {
    change(f)
    const options = { root: f.root, now: NOW, probe, worktree: path.join(f.temporary, 'worktree'), insideSandbox: false }
    const dry = prune({ ...options, dryRun: true })
    assert.equal(dry.scanned, 1, `${label}: host count is reported`)
    assert.equal(dry.classes[expected].count, 1, label)
    assert.ok(existsSync(f.host), `${label}: dry run preserves host`)
    const result = prune(options)
    assert.equal(result.classes[expected].count, 1, label)
    assert.equal(existsSync(f.host), expected !== 'removable', label)
    if (expected === 'removable') assert.ok(existsSync(path.join(f.root, '.archive', NAME, 'supervision', '1-2.json')), 'archive retains evidence')
  } finally { for (const dir of [f.slot, ...f.unlock]) if (existsSync(dir)) chmodSync(dir, 0o700); rmSync(f.temporary, { recursive: true, force: true }) }
}

export function runRootCase(prune) {
  const f = fixture()
  try {
    assert.throws(() => prune({ root: f.root, worktree: f.temporary, insideSandbox: false }), /inside a lane worktree/, 'root inside worktree is refused')
    assert.ok(existsSync(f.host), 'refusal preserves host')
    writeFileSync(path.join(f.host, 'worktree'), `${f.temporary}\n`)
    assert.throws(() => prune({ root: f.root, worktree: path.join(f.temporary, 'unrelated'), insideSandbox: false }), /inside a lane worktree/, 'recorded worktree containment is refused')
  } finally { rmSync(f.temporary, { recursive: true, force: true }) }
}

export function runIdentityRaceCase(prune) {
  const f = fixture()
  const seen = new Set()
  try {
    const probe = (identity) => { if (seen.has(identity.pid)) return 'live'; seen.add(identity.pid); return 'gone' }
    const result = prune({ root: f.root, now: NOW, probe, worktree: path.join(f.temporary, 'worktree'), insideSandbox: false })
    assert.equal(result.archived, 0, 'a re-check that finds a live worker keeps the host')
    assert.ok(existsSync(f.host), 'host stays in place')
    assert.equal(result.classes.live.count, 1, 'reported as live')
  } finally { rmSync(f.temporary, { recursive: true, force: true }) }
}

export function runWorktreeRaceCase(prune) {
  const f = fixture()
  let calls = 0
  try {
    const probe = () => { calls += 1; if (calls > 2) mkdirSync(f.gone, { recursive: true }); return 'gone' }
    const result = prune({ root: f.root, now: NOW, probe, worktree: path.join(f.temporary, 'worktree'), insideSandbox: false })
    assert.equal(result.archived, 0, 'a worktree recreated before the re-check keeps the host')
    assert.ok(existsSync(f.host), 'host stays in place')
    assert.equal(result.classes['worktree present'].count, 1, 'reported as worktree present')
  } finally { rmSync(f.temporary, { recursive: true, force: true }) }
}

export function runSandboxCase(prune) {
  const f = fixture()
  const options = { root: f.root, now: NOW, probe: () => 'gone', worktree: path.join(f.temporary, 'worktree'), insideSandbox: true }
  try {
    assert.throws(() => prune(options), /lane sandbox/, 'prune refuses to run inside a lane sandbox')
    assert.ok(existsSync(f.host), 'refusal preserves host')
    assert.equal(prune({ ...options, dryRun: true }).classes.removable.count, 1, 'a dry run stays allowed')
  } finally { rmSync(f.temporary, { recursive: true, force: true }) }
}

export function runMarkerWhitespaceCase(prune) {
  const f = fixture()
  try {
    const lane = path.join(f.temporary, 'lane ')
    const root = path.join(lane, 'state')
    mkdirSync(path.join(root, NAME), { recursive: true, mode: 0o700 })
    writeFileSync(path.join(root, NAME, 'worktree'), `${lane}\n`)
    assert.throws(() => prune({ root, worktree: path.join(f.temporary, 'elsewhere'), insideSandbox: false }), /inside a lane worktree/, 'a marker path ending in a space is kept verbatim')
  } finally { rmSync(f.temporary, { recursive: true, force: true }) }
}

export function runPinnedReadCases(read) {
  const f = fixture()
  try {
    const file = path.join(f.slot, '1-2.json')
    assert.ok(read(file, lstatSync(file)).length > 0, 'an unchanged regular file is read')
    const info = lstatSync(file)
    const outside = path.join(f.temporary, 'outside')
    writeFileSync(outside, 'secret')
    rmSync(file)
    symlinkSync(outside, file)
    assert.throws(() => read(file, info), (error) => error.code === 'ELOOP', 'a file swapped for a symlink is never followed')
    rmSync(file)
    writeFileSync(file, '{}')
    const replaced = path.join(f.temporary, 'replacement')
    writeFileSync(replaced, '{}')
    const before = lstatSync(file)
    renameSync(replaced, file)
    assert.throws(() => read(file, before), /changed while reading/, 'a different file at the same path is refused')
  } finally { rmSync(f.temporary, { recursive: true, force: true }) }
}

export function runRaceCase(prune) {
  const f = fixture()
  let changed = false
  try {
    const probe = () => {
      if (!changed) { writeFileSync(path.join(f.host, 'late-write'), 'changed'); age(f.host); changed = true }
      return 'gone'
    }
    const result = prune({ root: f.root, now: NOW, probe, worktree: path.join(f.temporary, 'worktree'), insideSandbox: false })
    assert.equal(result.archived, 0, 'changed state is never archived')
    assert.ok(existsSync(f.host), 'changed state remains in place')
  } finally { rmSync(f.temporary, { recursive: true, force: true }) }
}

export function runProbeCases(probe) {
  const stat = (start) => `123 (worker name) S ${Array(18).fill('0').join(' ')} ${start}`
  const procfs = { readProcessStat: () => stat(456), processDirectoryStat: () => ({}) }
  assert.equal(probe({ pid: 123, startTime: 456 }, { platform: 'linux', procfs }), 'live', 'matching ticks are live')
  assert.equal(probe({ pid: 123, startTime: 455 }, { platform: 'linux', procfs }), 'gone', 'reused PID is gone by identity')
  for (const platform of ['darwin', 'win32']) assert.equal(probe({}, { platform, procfs }), 'unknown', `${platform} retains unknown identity`)
  const missing = () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }) }
  const absent = { readProcessStat: (pid) => pid === 'self' ? stat(1) : missing(), processDirectoryStat: missing }
  assert.equal(probe({ pid: 123 }, { platform: 'linux', procfs: absent }), 'gone', 'absent process is gone')
  const listed = { readProcessStat: absent.readProcessStat, processDirectoryStat: () => ({}) }
  assert.equal(probe({ pid: 123 }, { platform: 'linux', procfs: listed }), 'unknown', 'a stat ENOENT with a present pid directory is unknown')
  assert.equal(probe({}, { platform: 'linux', procfs: { readProcessStat: missing, processDirectoryStat: missing } }), 'unknown', 'missing procfs is unknown')
  assert.equal(probe({}, { platform: 'linux', procfs: { ...procfs, readProcessStat: () => 'invalid' } }), 'unknown', 'unparsable process stat is unknown')
}

export function runLaunchCoexistenceCase(prune, ensure) {
  const f = fixture()
  const worktree = path.join(f.temporary, 'worktree')
  mkdirSync(worktree)
  const options = { base: f.temporary, env: { WT_LANE_HOST_STATE: f.root }, insideSandbox: false }
  try {
    const dir = ensure(worktree, options)
    assert.ok(existsSync(dir), 'normal launch creates host')
    const stale = new Date(Date.now() - 3 * 86400_000)
    utimesSync(dir, stale, stale)
    const before = lstatSync(dir).mtimeMs
    ensure(worktree, options)
    assert.equal(lstatSync(dir).mtimeMs, before, 'a lookup never touches the host directory mtime')
    mkdirSync(path.join(f.root, '.prune.lock'))
    assert.doesNotThrow(() => ensure(worktree, options), 'launch never waits on the prune lock')
    assert.throws(() => prune({ root: f.root, worktree, insideSandbox: false }), /\.prune\.lock.*another prune is running or a crashed prune left it/s, 'second prune names the lock')
    assert.throws(() => prune({ root: f.root, worktree, ageMs: 1000, insideSandbox: false }), /at least 24 hours/, 'minimum retention is enforced')
  } finally { rmSync(f.temporary, { recursive: true, force: true }) }
}

export function runLookupKeepsAgeCase(prune, ensure) {
  const f = fixture()
  const worktree = path.join(f.temporary, 'worktree')
  mkdirSync(worktree)
  const options = { base: f.temporary, env: { WT_LANE_HOST_STATE: f.root }, insideSandbox: false }
  try {
    const stale = new Date(Date.now() - 3 * 86400_000)
    const dir = ensure(worktree, options)
    const slot = path.join(dir, 'supervision')
    mkdirSync(slot, { mode: 0o700 })
    writeFileSync(path.join(slot, 'current.json'), JSON.stringify({ runId: '1-2' }))
    writeFileSync(path.join(slot, '1-2.json'), JSON.stringify({ ...f.record, exitedAt: stale.toISOString(), worktree: realpathSync.native(worktree) }))
    for (const target of [path.join(slot, 'current.json'), path.join(slot, '1-2.json'), path.join(dir, 'worktree'), slot, dir]) utimesSync(target, stale, stale)
    ensure(worktree, options)
    rmSync(worktree, { recursive: true })
    const result = prune({ root: f.root, now: Date.now(), probe: () => 'gone', worktree: path.join(f.temporary, 'other'), dryRun: true, insideSandbox: false })
    assert.equal(result.scanned, 2, 'fixture host and looked-up host are both scanned')
    assert.equal(result.classes.removable.count, 1, 'a poll-style lookup keeps an aged gone host removable')
    assert.equal(result.classes['too recent'].count, 1, 'only the fixture host (dated in the future) is too recent')
  } finally { rmSync(f.temporary, { recursive: true, force: true }) }
}

export function runMalformedStatCases(probe) {
  const fields = `S ${Array(18).fill('0').join(' ')} 999`
  for (const stat of [`not-a-pid (worker) ${fields}`, `999 (worker) ${fields}`, `123 worker ${fields}`, `123 (worker) ? ${Array(18).fill('0').join(' ')} 999`]) {
    const procfs = { readProcessStat: () => stat, processDirectoryStat: () => ({}) }
    assert.equal(probe({ pid: 123, startTime: 456 }, { platform: 'linux', procfs }), 'unknown', 'malformed or mismatched stat header never proves identity gone')
  }
}

export function runStrictStatCases(probe) {
  const zeros = (count) => Array(count).fill('0')
  const stat = (state, middle, start) => `123 (worker) ${[state, ...middle, start].join(' ')}`
  const run = (text) => probe({ pid: 123, startTime: 456 }, { platform: 'linux', procfs: { readProcessStat: () => text, processDirectoryStat: () => ({}) } })
  for (const state of [...'RSDZTtWXxKPI']) assert.equal(run(stat(state, zeros(18), '456')), 'live', `state ${state} is accepted`)
  assert.equal(run(stat('S', ['-5', ...zeros(17)], '456')), 'live', 'signed numeric fields are accepted')
  const bad = { 'unknown state letter': stat('Q', zeros(18), '456'), 'two-character state': stat('SS', zeros(18), '456'),
    'garbage middle field': stat('S', ['x', ...zeros(17)], '456'), 'scientific middle field': stat('S', ['1e3', ...zeros(17)], '456'),
    'hex start time': stat('S', zeros(18), '0x1c8'), 'scientific start time': stat('S', zeros(18), '4.56e2'), 'zero start time': stat('S', zeros(18), '0'),
    'negative start time': stat('S', zeros(18), '-456'), 'unsafe start time': stat('S', zeros(18), '99999999999999999999'),
    'too few fields': stat('S', zeros(10), '456'), 'doubled separator': `123 (worker) S ${zeros(18).join(' ')}  456` }
  for (const [label, text] of Object.entries(bad)) assert.equal(run(text), 'unknown', label)
}
