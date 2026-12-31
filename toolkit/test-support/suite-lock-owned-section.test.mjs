import assert from 'node:assert/strict'
import { test } from 'node:test'
import path from 'node:path'
import { admissionRuntime } from './suite-lock-admission-fixtures.mjs'

const bin = path.resolve(import.meta.dirname, '../../plugin/bin')
const directory = '/fixture/writer.d'
const largeId = 2n ** 60n

function fixture({ before = largeId, after = before, dev = 1n, nextDev = dev, age = 10001, owner } = {}) {
  const runtime = admissionRuntime(bin)
  const { fs, clock } = runtime
  fs.mkdirSync(directory)
  if (owner) fs.writeFileSync(`${directory}/owner.json`, JSON.stringify({ pid: owner }))
  clock.dead.add(456)
  const calls = [], mutations = []
  for (const name of ['renameSync', 'rmSync']) {
    const original = fs[name].bind(fs)
    fs[name] = (...args) => { mutations.push([name, ...args]); return original(...args) }
  }
  const api = runtime.load('lib/host/suite-lock-owned-section.mjs')
  const stat = (file, options) => {
    const second = calls.length > 0
    calls.push({ file, options: options && { ...options } })
    const value = { ino: second ? after : before, dev: second ? nextDev : dev,
      mtimeMs: BigInt(clock.now - age) }
    return options?.bigint ? value : Object.fromEntries(Object.entries(value).map(([key, number]) => [key, Number(number)]))
  }
  return { reclaim: () => api.reclaimSection(directory, { stat }), fs, calls, mutations }
}

test('reclamation exposes the narrow stat seam', () => {
  const api = admissionRuntime(bin).load('lib/host/suite-lock-owned-section.mjs')
  assert.equal(typeof api.reclaimSection, 'function', 'reclamation must expose an injectable stat seam')
})

for (const field of ['ino', 'dev']) test(`different exact ${field} values that round alike retain the replacement`, () => {
  assert.equal(Number(largeId), Number(largeId + 1n))
  const options = field === 'ino' ? { after: largeId + 1n } : { dev: largeId, nextDev: largeId + 1n }
  const f = fixture(options)
  assert.equal(f.reclaim(), false, `different exact ${field} values must not reclaim the replacement`)
  assert.deepEqual(f.mutations, [], 'identity mismatch must never rename or remove')
  assert.equal(f.fs.existsSync(directory), true)
})

for (const [before, after] of [[0n, 0n], [0n, largeId], [largeId, 0n]]) test(`zero inode ${before}/${after} never authorizes reclamation`, () => {
  const f = fixture({ before, after })
  assert.equal(f.reclaim(), false, 'zero inode must never authorize reclamation')
  assert.deepEqual(f.mutations, [])
})

test('unchanged old ownerless section is reclaimed with exact stat reads', () => {
  const f = fixture()
  assert.equal(f.reclaim(), true, 'unchanged old section must be reclaimed')
  assert.equal(f.fs.existsSync(directory), false)
  assert.deepEqual(f.calls, [0, 1].map(() => ({ file: directory, options: { bigint: true } })))
  assert.deepEqual(f.mutations.map(([name]) => name), ['renameSync', 'rmSync'])
  assert.equal(f.mutations[0][1], directory)
  assert.equal(f.mutations[1][1], f.mutations[0][2])
})

test('unchanged section with a dead owner is reclaimed even when young', () => {
  const f = fixture({ owner: 456, age: 0 })
  assert.equal(f.reclaim(), true, 'dead owner section must be reclaimed without waiting')
  assert.equal(f.fs.existsSync(directory), false)
})

for (const age of [0, 9999, 10000]) test(`ownerless section aged ${age} milliseconds stays`, () => {
  const f = fixture({ age })
  assert.equal(f.reclaim(), false, 'young ownerless section must stay through the exact age boundary')
  assert.deepEqual(f.mutations, [])
})

test('live owner section stays regardless of age', () => {
  const f = fixture({ owner: 123, age: 100000 })
  assert.equal(f.reclaim(), false, 'live owner section must never be reclaimed merely by age')
  assert.deepEqual(f.mutations, [])
})
