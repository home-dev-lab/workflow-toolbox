import assert from 'node:assert/strict'
import { test } from 'node:test'
import { memoryFiles } from './unit-memory-files.mjs'
import { fixedDate, NOW } from './unit-host-clock.mjs'
import { fixture, events, fresh } from './launcher-unit-fixtures.mjs'

test('memory writes and renames require an existing parent', () => {
  const fs = memoryFiles(() => 100)
  assert.throws(() => fs.writeFileSync('/missing/file', 'bytes'), { code: 'ENOENT' })
  fs.mkdirSync('/owned'); fs.writeFileSync('/owned/a', 'first')
  assert.throws(() => fs.renameSync('/owned/a', '/missing/file'), { code: 'ENOENT' })
  assert.equal(fs.readFileSync('/owned/a', 'utf8'), 'first')
})

test('memory descriptors retain identity and partial writes preserve byte positions', () => {
  let now = 100
  const fs = memoryFiles(() => now)
  fs.mkdirSync('/owned'); fs.writeFileSync('/owned/a', 'π✓')
  const fd = fs.openSync('/owned/a', fs.constants.O_RDWR)
  fs.renameSync('/owned/a', '/owned/b'); fs.writeFileSync('/owned/a', 'replacement')
  assert.equal(fs.readFileSync(fd, 'utf8'), 'π✓')
  now = 200
  fs.writeSync(fd, Buffer.from('XYZ'), 1, 2, 2)
  assert.deepEqual(fs.readFileSync('/owned/b'), Buffer.from([0xcf, 0x80, 0x59, 0x5a, 0x93]))
  assert.equal(fs.statSync('/owned/b').mtimeMs, 200)
  assert.equal(fs.readFileSync('/owned/a', 'utf8'), 'replacement')
  fs.closeSync(fd)
})

test('fixed Date follows an advancing clock without reading ambient time', () => {
  let now = NOW
  const Date = fixedDate(() => now)
  assert.equal(Date.now(), 1768478400000)
  now += 17
  assert.equal(new Date().getTime(), 1768478400017)
  assert.equal(new Date(0).getTime(), 0)
})

test('launcher output and exit callbacks execute before the captured result', () => {
  const f = fixture()
  events.appendLauncherEvent('delegate', { key: 'A', line: 'π✓' }, f.options)
  const result = fresh(f, `const {startLauncherWait}=await import(${JSON.stringify(new URL('../../../../../plugin/bin/lib/launcher-wait.mjs', import.meta.url).href)});
    process.on('exit',()=>fs.writeSync(2,'finished\\n'));startLauncherWait('delegate',{...options,timeout:0});`)
  assert.deepEqual(result, { status: 0, stdout: 'π✓\n', stderr: 'finished\n' })
})

test('memory hard links share bytes, exclusive opens reject collisions, and append extends', () => {
  const fs = memoryFiles(() => 7)
  fs.mkdirSync('/owned'); fs.writeFileSync('/owned/a', 'A')
  fs.linkSync('/owned/a', '/owned/b')
  assert.equal(fs.statSync('/owned/b').nlink, 2)
  assert.throws(() => fs.openSync('/owned/a', fs.constants.O_CREAT | fs.constants.O_EXCL), { code: 'EEXIST' })
  fs.appendFileSync('/owned/a', 'B')
  assert.equal(fs.readFileSync('/owned/b', 'utf8'), 'AB')
  fs.unlinkSync('/owned/a'); assert.equal(fs.statSync('/owned/b').nlink, 1)
})
