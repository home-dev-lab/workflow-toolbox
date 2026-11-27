import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { sameIdentity } from '../../../../../plugin/bin/lib/host/lane-lock-wait.mjs'

const MODULE = new URL('../../../../../plugin/bin/lib/host/lane-queue-wait.mjs', import.meta.url)
// Reference expression before extracting otherLockHolder. Keep this independent of the candidate.
const REFERENCE = `function readRootState(root, broker, deps) {
  const now = deps.now()
  const lock = deps.readLock({ env: deps.env, root, now: () => now })
  const tickets = deps.readQueue(path.join(root, 'queue.d'), now)
    .filter((entry) => entry.ageMs >= 0 && entry.ageMs < TICKET_FRESH_MS && sameLiveIdentity(entry.holder, broker))
  if (lock.held && (!lock.holder || typeof lock.holder !== 'object')) throw unproved('suite lock holder unreadable')
  const holder = lock.held ? lock.holder : null
  const holderRow = holder && safeInteger(holder.pid) ? readIfPresent(holder.pid, deps) : null
  return {
    root,
    tickets: tickets.map((entry) => entry.number),
    brokerHolds: Boolean(holder) && (holder.pid === broker.pid || sameLiveIdentity(holder, broker)),
    otherHolder: holderRow && holder.pid !== broker.pid && sameLiveIdentity(holder, holderRow) ? { pid: holderRow.pid, startTime: holderRow.startTime } : null,
  }
}`

function declaration(source, name) {
  const start = source.indexOf(`function ${name}(`)
  assert.notEqual(start, -1, `missing ${name}`)
  return source.slice(start, source.indexOf('\n}', start) + 2)
}

function compile(source, body) {
  const prelude = ['class Unproved extends Error {}', 'const unproved = (reason) => new Unproved(reason)',
    'const safeInteger = Number.isSafeInteger', "const exited = (error) => error?.code === 'ENOENT' || error?.code === 'ESRCH'",
    declaration(source, 'readIfPresent'), declaration(source, 'sameLiveIdentity')].join('\n')
  return vm.runInNewContext(`${prelude}\n${body}\nreadRootState`, { path, sameIdentity, TICKET_FRESH_MS: 30_000 })
}

function tracked(value, label, trace) {
  if (!value || typeof value !== 'object') return value
  return new Proxy(value, { get(target, key) {
    trace.push(`${label}.${String(key)}`)
    return tracked(target[key], `${label}.${String(key)}`, trace)
  } })
}

function fixture(holder, ageMs, mode, trace) {
  const broker = tracked({ pid: 81, startTime: 810, namespace: 'ns' }, 'broker', trace)
  const lock = tracked({ held: mode !== 'free', holder }, 'lock', trace)
  const ticket = tracked({ number: 7, ageMs, holder: { pid: 81, startTime: 810, pidNamespace: 'ns' } }, 'ticket', trace)
  const deps = {
    env: tracked({}, 'env', trace),
    now() { trace.push(['now', this === deps]); return 1000 },
    readLock(options) { trace.push(['lock', this === deps, options.root, options.now()]); return lock },
    readQueue(dir, now) { trace.push(['queue', this === deps, dir, now]); return [ticket] },
    readProcess(pid) {
      trace.push(['process', this === deps, pid])
      if (mode === 'gone') throw Object.assign(new Error('gone'), { code: 'ENOENT' })
      if (mode === 'denied') throw Object.assign(new Error('denied'), { code: 'EACCES' })
      return tracked({ pid, startTime: mode === 'reused' ? 501 : 500, namespace: 'ns' }, 'row', trace)
    },
  }
  return { broker, deps }
}

function outcome(fn, holder, ageMs, mode) {
  const trace = [], { broker, deps } = fixture(holder, ageMs, mode, trace)
  try { return JSON.stringify({ value: fn('/lock', broker, deps), trace }) }
  catch (error) { return JSON.stringify({ error: { name: error.name, message: error.message, code: error.code }, trace }) }
}

export function assertRootStateEquivalent(source = readFileSync(MODULE, 'utf8')) {
  const candidateBody = source.includes('function otherLockHolder(') ? `${declaration(source, 'otherLockHolder')}\n${declaration(source, 'readRootState')}` : declaration(source, 'readRootState')
  const reference = compile(source, REFERENCE), candidate = compile(source, candidateBody)
  const holders = [null, undefined, 0, '', 'bad', {}, { pid: '50' }, { pid: 50, startTime: 500, pidNamespace: 'ns' },
    { pid: 81, startTime: 810, pidNamespace: 'ns' }, { pid: 50, startTime: 500, pidNamespace: 'other' }]
  let count = 0
  for (const holder of holders) for (const ageMs of [-1, 0, 29_999, 30_000]) for (const mode of ['held', 'free', 'gone', 'denied', 'reused']) {
    assert.equal(outcome(candidate, holder, ageMs, mode), outcome(reference, holder, ageMs, mode), `readRootState differential case ${count}`)
    count += 1
  }
  return count
}
