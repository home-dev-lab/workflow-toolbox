// Unit: real filesystem operations are confined to a case-owned temporary root.
import assert from 'node:assert/strict'
import path from 'node:path'
import { test, fs, process, events, fixture, fresh, held, moduleUrl } from './helpers/launcher-cases.mjs'
import { nativeHost, windowsFlushFiles, windowsShapedFiles } from './helpers/launcher-unit-fixtures.mjs'
const readFileSync = (...args) => fs.readFileSync(...args)
const readdirSync = (...args) => fs.readdirSync(...args)

// Each case runs on this host's own journal handle, and with the Windows handle injected
// (no O_APPEND, launcher-journal.mjs journalOpenFlags). Without O_APPEND an unpositioned write lands at
// the file pointer, not at the end, so a torn write must be issued at the position the caller asked for.
// 'native' (null) is the platform of the host the fixture runs on, read when the case runs: read at
// import, before any fixture exists, the unit host answers its 'linux' default even on Windows, and the
// POSIX journal path over a Windows filesystem (directory fsync among others) fails there with EPERM.
// The simulated Windows host replays that refusal on any host, in the unit runs only.
const simulatedWindows = () => nativeHost('win32', windowsFlushFiles(windowsShapedFiles()))
const platforms = [['native', null], ['injected win32', 'win32'], ['native on a simulated Windows host', null, simulatedWindows]]
const printedWrite = String.raw`Buffer.isBuffer(bytes)&&bytes.includes(Buffer.from('"type":"printed"'))`
// writeFrame calls write(fd, bytes, offset, length, position): keep the offset and the position.
const tornWrite = 'write(fd,bytes,args[0],20,args[2])'
const waitUrl = JSON.stringify(moduleUrl('lib/launcher-wait.mjs'))
const claimOnly = /^[0-9a-f]{8}:[0-9a-f]{64}:\{"v":1,"type":"claim"[^\n]*\n$/

function journalFixture(t, platform, host) {
  const f = fixture(t, undefined, host?.())
  f.options.platform = platform ?? process.platform
  events.appendLauncherEvent('delegate', { key: 'A', line: 'A' }, f.options)
  return f
}

for (const [label, platform, host] of platforms) {
  test(`journal append: partial failures roll back before each bounded retry [${label}]`, (t) => {
    const f = journalFixture(t, platform, host)
    const result = fresh(f, String.raw`const write=fs.writeSync;let attempts=0;
      fs.writeSync=(fd,bytes,...args)=>{if(${printedWrite}){
        attempts++;${tornWrite};throw Object.assign(new Error('full after append'),{code:'ENOSPC'})}return write(fd,bytes,...args)};
      syncBuiltinESMExports();const {startLauncherWait}=await import(${waitUrl});
      process.on('exit',()=>fs.writeSync(2,'record-attempts='+attempts+'\n'));
      startLauncherWait('delegate',{...options,timeout:0});`, 1)
    assert.equal(result.stdout, 'A\n')
    assert.match(result.stderr, /launcher-journal-append-failed/)
    assert.match(result.stderr, /record-attempts=3/, 'failed appends must have bounded retries')
    assert.match(readFileSync(path.join(f.box, 'delivery.journal'), 'utf8'), claimOnly,
      'an exhausted partial append must restore the known valid claim boundary, claim frame intact')
    const lines = []
    events.takeLauncherEvent('delegate', { ...f.options, deliver: (event) => { lines.push(event.line) } })
    assert.deepEqual(lines, ['A'])
    assert.equal(readdirSync(path.join(f.box, 'done')).length, 1)
    assert.deepEqual(readdirSync(f.box).filter((name) => name.startsWith('claimed-')), [])
  })

  test(`journal append: a transient partial write retries and exits normally [${label}]`, (t) => {
    const f = journalFixture(t, platform, host)
    const result = fresh(f, String.raw`const write=fs.writeSync;let attempts=0;
      fs.writeSync=(fd,bytes,...args)=>{if(${printedWrite}&&++attempts===1){${tornWrite};throw Object.assign(new Error('transient'),{code:'ENOSPC'})}return write(fd,bytes,...args)};
      syncBuiltinESMExports();const {startLauncherWait}=await import(${waitUrl});
      process.on('exit',()=>{assert.equal(attempts,2)});startLauncherWait('delegate',{...options,timeout:0});`)
    assert.equal(result.stdout, 'A\n')
    const reasons = []
    assert.equal(events.takeLauncherEvent('delegate', { ...f.options, reportReason: (line) => reasons.push(line) }), null)
    assert.deepEqual(reasons, [], 'a retried append must leave a journal the next reader parses without repair')
  })

  // A real process death needs the real host; a simulated host has no real-run counterpart.
  if (!host) test(`journal append: death during a printed frame retains the claim and permits one replay [${label}]`, async (t) => {
    const f = journalFixture(t, platform)
    const reader = await held(t, f, String.raw`const write=fs.writeSync;
      fs.writeSync=(fd,bytes,...args)=>{if(${printedWrite}){${tornWrite};hold()}return write(fd,bytes,...args)};
      syncBuiltinESMExports();const m=await import(eventUrl);m.takeLauncherEvent('delegate',{...options,deliver:item=>fs.writeSync(1,item.line+'\n')});`)
    reader.child.kill('SIGKILL'); await reader.ended
    assert.equal(reader.output.join(''), 'A\n')
    const lines = []
    const options = { ...f.options, reportReason: () => {}, deliver: (event) => { lines.push(event.line) } }
    assert.equal(events.takeLauncherEvent('delegate', options), null, 'repair must retain the claim for a subsequent invocation')
    assert.equal(readdirSync(path.join(f.box, 'done')).length, 0)
    events.takeLauncherEvent('delegate', options)
    assert.deepEqual(lines, ['A'])
    assert.equal(readdirSync(path.join(f.box, 'done')).length, 1)
  })

  test(`journal rollback boundary: failed rollback retains torn evidence and may replay after repair [${label}]`, (t) => {
    const f = journalFixture(t, platform, host)
    const result = fresh(f, String.raw`const write=fs.writeSync;
      fs.writeSync=(fd,bytes,...args)=>{if(${printedWrite}){${tornWrite};throw Object.assign(new Error('denied'),{code:'EACCES'})}return write(fd,bytes,...args)};
      fs.ftruncateSync=()=>{throw Object.assign(new Error('rollback denied'),{code:'EIO'})};
      syncBuiltinESMExports();const {startLauncherWait}=await import(${waitUrl});
      startLauncherWait('delegate',{...options,timeout:0});`, 1)
    assert.equal(result.stdout, 'A\n')
    assert.match(result.stderr, /launcher-journal-append-failed/)
    assert.match(result.stderr, /launcher delivery unknown/)
    const lines = []
    const options = { ...f.options, reportReason: () => {}, deliver: (event) => { lines.push(event.line) } }
    assert.equal(events.takeLauncherEvent('delegate', options), null)
    assert.deepEqual(lines, [], 'repair cannot acknowledge or print in the torn-tail invocation')
    events.takeLauncherEvent('delegate', options)
    assert.deepEqual(lines, ['A'], 'a retry must deliver when complete evidence never existed')
    assert.equal(events.takeLauncherEvent('delegate', f.options), null)
  })
}
