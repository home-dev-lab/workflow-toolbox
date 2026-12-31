import assert from 'node:assert/strict'
import { test } from 'node:test'
import { memoryFiles } from './unit-memory-files.mjs'
import { fixedDate, NOW } from './unit-host-clock.mjs'
import { fixture, events, fresh, nativeHost, windowsShapedFiles } from './launcher-unit-fixtures.mjs'
import { repositoryRoot } from './unit-host-files.mjs'
import { unitHost, replaceSource } from './unit-host.mjs'
import { fileURLToPath } from 'node:url'
import { processEnds } from './process-ends.mjs'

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

const waitSource = `const {startLauncherWait}=await import(${JSON.stringify(new URL('../../../../../plugin/bin/lib/launcher-wait.mjs', import.meta.url).href)});
    process.on('exit',()=>fs.writeSync(2,'finished\\n'));startLauncherWait('delegate',{...options,timeout:0});`

// Windows stats carry no owner uid and mode 0o666: the CI Windows reds of every launcher case, reproduced on any host.
test('launcher cases on Windows-shaped stats deliver under the win32 host and refuse under a POSIX claim', (t) => {
  const files = windowsShapedFiles(), reasons = []
  const posix = fixture(t, undefined, nativeHost('linux', files))
  const refused = events.appendLauncherEvent('delegate', { key: 'A', line: 'A' }, { ...posix.options, reportReason: (line) => { reasons.push(line) } })
  assert.equal(refused.ok, false)
  assert.match(reasons.join('\n'), /launcher-storage-not-private/)
  const windows = fixture(t, undefined, nativeHost('win32', files))
  assert.equal(events.appendLauncherEvent('delegate', { key: 'A', line: 'π✓' }, windows.options).key, 'A')
  assert.deepEqual(fresh(windows, waitSource), { status: 0, stdout: 'π✓\n', stderr: 'finished\n' })
})

test('the repository root drops the trailing separator of a POSIX and a Windows directory URL', () => {
  const posix = repositoryRoot(new URL('file:///a/workflow-toolbox/'), (url) => fileURLToPath(url, { windows: false }))
  const windows = repositoryRoot(new URL('file:///D:/a/workflow-toolbox/'), (url) => fileURLToPath(url, { windows: true }))
  assert.deepEqual([posix, windows], ['/a/workflow-toolbox', 'D:\\a\\workflow-toolbox'])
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

test('asynchronous process imports forward exact arguments through the declared host double', () => {
  const file = fileURLToPath(new URL('./transport-fixture.mjs', import.meta.url))
  replaceSource(file, "import { spawn } from 'node:child_process'; export const launch = (...args) => spawn(...args)")
  const host = unitHost()
  const calls = [], child = { pid: 73 }
  host.spawn = (...args) => { calls.push(args); return child }
  try {
    const result = host.load(file).launch('fixture', ['run', '--model', 'fixture/model'], { cwd: '/owned', stdio: ['ignore', 'pipe', 'pipe'] })
    assert.equal(result, child)
    assert.deepEqual(calls, [['fixture', ['run', '--model', 'fixture/model'], { cwd: '/owned', stdio: ['ignore', 'pipe', 'pipe'] }]])
  } finally { replaceSource(file, '') }
})

test('shared process ends retain output, stream events and the natural completion code', () => {
  const writes = [], codes = [], events = []
  const process = processEnds({ stdout: { write: text => { writes.push(text); return true } } }, code => codes.push(code))
  process.stdout.on('error', error => events.push(error.message))
  process.stderr.on('error', error => events.push(error.message))
  process.stdout.write('answer')
  process.stdout.emit('error', new Error('closed output'))
  process.stderr.emit('error', new Error('closed diagnostic'))
  process.stdin.pause(); process.stdin.destroy()
  process.exitCode = 7
  assert.deepEqual([process.exitCode, codes, writes, events], [7, [7], ['answer'], ['closed output', 'closed diagnostic']])
})

test('another converted entry uses the shared ends without a new local process fake', () => {
  const file = fileURLToPath(new URL('./converted-entry.mjs', import.meta.url))
  replaceSource(file, `const { naturalExit } = require('../../../../../plugin/bin/lib/natural-exit.mjs');
    process.stdout.on('error', () => {}); process.stdout.write('complete'); naturalExit(19, process.stdin)`)
  try {
    const host = unitHost()
    host.load(file)
    assert.equal(host.process.exitCode, 19)
    assert.deepEqual(host.stdout, ['complete'])
  } finally { replaceSource(file, '') }
})
