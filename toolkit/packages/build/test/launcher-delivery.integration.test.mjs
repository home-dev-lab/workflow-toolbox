// Integration: SIGKILL bypasses acknowledgement and cleanup in a real reader process.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { events, fixture, held } from './helpers/launcher-fixtures.mjs'

test('a waiter killed after print but before acknowledge replays once', async (t) => {
  const f = fixture(t)
  events.appendLauncherEvent('delegate', { key: 'A', line: 'A' }, f.options)
  const reader = await held(t, f, String.raw`const m=await import(eventUrl);
    m.takeLauncherEvent('delegate',{...options,deliver:item=>{fs.writeSync(1,item.line+'\n');hold()}});`)
  reader.child.kill('SIGKILL'); await reader.ended
  assert.equal(reader.output.join(''), 'A\n')
  assert.equal(events.takeLauncherEvent('delegate', f.options)?.line, 'A')
  assert.equal(events.takeLauncherEvent('delegate', f.options), null)
})
