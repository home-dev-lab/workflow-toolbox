// Unit: real filesystem operations are confined to a case-owned temporary root.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fs, routing, pendingEvents as events, gateFixture } from './helpers/launcher-unit-fixtures.mjs'
import * as realFs from 'node:fs'
import path from 'node:path'

test('completion retry retains one key after durable reservation and emits no successful diagnostics', (t) => {
  const f = gateFixture(t), reasons = [], renames = []
  const completion = { emitter: 'synthetic', cwd: f.root, exit: 9, nonce: 'stable' }
  const result = routing.publishLauncherCompletion(completion, f.env, { stateRoot: f.stateRoot, reportReason: (reason) => reasons.push(reason),
    rename: (from, to) => { renames.push(to); if (renames.length < 3) throw new Error('synthetic sharing failure'); fs.renameSync(from, to) } })
  assert.equal(result.status, 'published')
  assert.equal(renames.length, 3, 'publication must retry twice')
  assert.equal(new Set(renames).size, 1, 'retry must reuse the durable reservation')
  assert.equal(events(f).length, 1)
  assert.deepEqual(reasons, [])
})

test('completion failure reports once even when the reporter throws', (t) => {
  const f = gateFixture(t), reasons = []
  const result = routing.publishLauncherCompletion({ emitter: 'synthetic', cwd: f.root, exit: 9, nonce: 'stable' }, f.env,
    { stateRoot: f.stateRoot, rename: () => { throw new Error('synthetic permanent failure') },
      reportReason: (reason) => { reasons.push(reason); throw new Error('synthetic reporter failure') } })
  assert.equal(result.status, 'failed')
  assert.equal(reasons.length, 1)
  assert.match(result.reason, /synthetic permanent failure/)
})

test('completion fixture uses the explicit native filesystem and production default rename', (t) => {
  const f = gateFixture(t)
  assert.throws(() => fs.writeFileSync(path.join(f.root, 'missing', 'event'), 'bytes'), { code: 'ENOENT' })
  const result = routing.publishLauncherCompletion({ emitter: 'synthetic', cwd: f.root, exit: 0, nonce: 'native' }, f.env,
    { stateRoot: f.stateRoot })
  assert.equal(result.status, 'published')
  const directory = path.join(f.root, 'wt-launcher-events', 'synthetic', 'pending')
  const names = realFs.readdirSync(directory)
  assert.equal(names.length, 1)
  assert.equal(JSON.parse(realFs.readFileSync(path.join(directory, names[0]), 'utf8')).launcherAgentId, 'synthetic')
})
