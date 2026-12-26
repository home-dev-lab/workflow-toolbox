// Unit: real filesystem operations are confined to a case-owned temporary root.
import { assert } from './helpers/unit-host.mjs'
import { paths as path } from './helpers/launcher-cases.mjs'
import { test, fs, process, events, fixture, fresh, held, live, moduleUrl, scanner, journalModule } from './helpers/launcher-cases.mjs'
const mkdirSync = (...args) => fs.mkdirSync(...args)
const readFileSync = (...args) => fs.readFileSync(...args)
const readdirSync = (...args) => fs.readdirSync(...args)
const renameSync = (...args) => fs.renameSync(...args)
const writeFileSync = (...args) => fs.writeFileSync(...args)
const writeSync = (...args) => fs.writeSync(...args)

const journalWrite = (...args) => writeSync(...args)

test('Windows append after compaction retains completed frames through the write callback', (t) => {
  const f = fixture(t), options = { ...f.options, platform: 'win32', journalWrite }
  mkdirSync(f.box, { recursive: true })
  const journal = journalModule.openLauncherJournal({ box: f.box }, options)
  let retained
  try {
    for (let index = 0; journal.bytes < 65_536; index++) {
      retained = ['claim', 'printed', 'done'].map((type) => ({ v: 1, type,
        name: `1-${index}-retained.json`, token: '11111111-1111-4111-8111-111111111111', at: options.now }))
      for (const record of retained) journalModule.appendJournalRecord(journal, record, options)
      if (journal.bytes < 65_536) journal.transactions.at(-1).projected = true
    }
    journalModule.compactLauncherJournal(journal, options)
    assert.equal(journal.transactions.length, 1, 'compaction must retain one completed transaction')
    const prefix = readFileSync(journal.file)
    const claim = { ...retained[0], name: '2-1-next.json' }
    journalModule.appendJournalRecord(journal, claim, options)
    const bytes = readFileSync(journal.file)
    assert.deepEqual(bytes.subarray(0, prefix.length), prefix, 'append must preserve every retained frame')
    assert.equal(bytes.length, journal.bytes, 'append must extend the compacted file at journal.bytes')
    journalModule.closeLauncherJournal(journal)
    const reopened = journalModule.openLauncherJournal({ box: f.box }, options)
    try { assert.deepEqual(reopened.transactions.flatMap((item) => item.records), [...retained, claim]) }
    finally { journalModule.closeLauncherJournal(reopened) }
  } finally { journalModule.closeLauncherJournal(journal) }
})

test('A: a slow reader never blocks a one-shot publisher', async (t) => {
  const f = fixture(t)
  events.appendLauncherEvent('delegate', { key: 'A', line: 'A' }, f.options)
  const reader = await held(t, f, String.raw`const m = await import(eventUrl);
    m.takeLauncherEvent('delegate',{...options,deliver:()=>hold()});`)
  const result = fresh(f, String.raw`const m = await import(eventUrl);
    const result=m.appendLauncherEvent('delegate',{key:'B',line:'B'},options);
    assert.equal(result?.line,'B','one-shot publication must succeed while a reader is slow');`)
  assert.equal(result.status, 0)
  reader.child.kill('SIGKILL'); await reader.ended
  const lines = []
  for (let event; (event = events.takeLauncherEvent('delegate', f.options));) lines.push(event.line)
  assert.deepEqual(lines.sort(), ['A', 'B'], 'both events must be delivered exactly once')
})

test('B: EACCES routing cannot change sweep or waiter caller exit', (t) => {
  const f = fixture(t); live(f)
  const result = fresh(f, String.raw`const mkdir=fs.mkdirSync;
    fs.mkdirSync=(file,...args)=>{if(String(file).includes('wt-launcher-events')) throw Object.assign(new Error('denied'),{code:'EACCES'});return mkdir(file,...args)};
    syncBuiltinESMExports();
    const {createLaneExitNotices}=await import(${JSON.stringify(moduleUrl('lib/lane-exit-notices.mjs'))});
    const store={load:()=>({entries:new Map(),baseline:false}),records:()=>[{record,modifiedAt:options.now}],resolveLaneReport:()=>({status:'none',searched:[],older:null})};
    createLaneExitNotices({...options,sessionId:'session',store,write:()=>{},stderr:line=>fs.writeSync(2,line+'\n')})();`)
  assert.match(result.stderr, /launcher-publish-failed.*EACCES/)
  const waiter = fresh(f, String.raw`const mkdir=fs.mkdirSync;
    fs.mkdirSync=(file,...args)=>{if(String(file).includes('wt-launcher-events')) throw Object.assign(new Error('denied'),{code:'EACCES'});return mkdir(file,...args)};
    syncBuiltinESMExports();
    const {startLauncherWait}=await import(${JSON.stringify(moduleUrl('lib/launcher-wait.mjs'))});
    startLauncherWait('delegate',{...options,timeout:0});`, 125)
  assert.match(waiter.stderr, /launcher-read-failed.*EACCES/)
})

test('B: cleanup EACCES cannot change a successful waiter exit', (t) => {
  const f = fixture(t)
  events.appendLauncherEvent('delegate', { key: 'A', line: 'A' }, f.options)
  const result = fresh(f, String.raw`const unlink=fs.unlinkSync;
    fs.unlinkSync=(file,...args)=>{if(String(file).includes('delivery.writer'))throw Object.assign(new Error('cleanup denied'),{code:'EACCES'});return unlink(file,...args)};
    syncBuiltinESMExports();
    const {startLauncherWait}=await import(${JSON.stringify(moduleUrl('lib/launcher-wait.mjs'))});
    startLauncherWait('delegate',{...options,timeout:0});`)
  assert.equal(result.stdout, 'A\n')
  assert.match(result.stderr, /launcher-cleanup-failed.*EACCES/)
  assert.equal(events.takeLauncherEvent('delegate', f.options), null)
})

test('C: archive failure prints nothing for that record and keeps scanning', (t) => {
  const f = fixture(t); delete f.record.launcherAgentId
  const second = { ...f.record, runId: '30-40' }; let writes = 0
  const store = { load: () => ({ entries: new Map(), baseline: false }),
    records: () => [f.record, second].map((record) => ({ record, modifiedAt: f.options.now })), resolveLaneReport: () => ({ status: 'none', searched: [], older: null }) }
  const s = scanner(f, { store, write: () => { if (++writes === 1) throw new Error('archive denied') } })
  s.sweep()
  assert.equal(s.lines.length, 1, 'only the successfully archived record may print')
  assert.match(s.lines[0], /runId=30-40/, 'one failed record must not stop the rest of the scan')
  s.sweep()
  assert.equal(s.lines.length, 2, 'retry must deliver the failed record without repeating the successful one')
})

test('D: SIGKILL after claim returns the dead reader event to pending', async (t) => {
  const f = fixture(t)
  events.appendLauncherEvent('delegate', { key: 'A', line: 'A' }, f.options)
  const reader = await held(t, f, String.raw`const m=await import(eventUrl);m.takeLauncherEvent('delegate',{...options,deliver:()=>hold()});`)
  assert.equal(readdirSync(path.join(f.box, 'pending')).length, 1, 'a journal claim retains its pending payload')
  assert.match(readFileSync(path.join(f.box, 'delivery.journal'), 'utf8'), /"type":"claim"/,
    'delivery must first append a durable journal claim')
  reader.child.kill('SIGKILL'); await reader.ended
  assert.equal(events.takeLauncherEvent('delegate', f.options)?.line, 'A', 'a positively dead reader must be recovered')
  assert.equal(events.takeLauncherEvent('delegate', f.options), null, 'recovered event must be acknowledged once')
})

test('E: two real readers race one event and exactly one prints', async (t) => {
  const f = fixture(t)
  events.appendLauncherEvent('delegate', { key: 'A', line: 'A' }, f.options)
  const first = await held(t, f, String.raw`const m=await import(eventUrl);m.takeLauncherEvent('delegate',{...options,deliver:item=>{fs.writeSync(1,item.line+'\n');hold()}});`)
  const second = fresh(f, String.raw`const m=await import(eventUrl);m.takeLauncherEvent('delegate',{...options,deliver:item=>{fs.writeSync(1,item.line+'\n')}});`)
  assert.equal(second.stdout, '', 'the losing reader must skip the already claimed event silently')
  writeFileSync(path.join(f.root, 'release'), 'release'); await first.ended
  assert.equal(first.output.join(''), 'A\n', 'only the claimer prints before acknowledgement')
  assert.equal(events.takeLauncherEvent('delegate', f.options), null)
})

test('F: Windows sharing retries are bounded and named without escaping', (t) => {
  const f = fixture(t)
  const result = fresh(f, String.raw`const m=await import(eventUrl);let calls=0;const reasons=[];
    const result=m.appendLauncherEvent('delegate',{key:'A',line:'A'},{...options,platform:'win32',
      link:()=>{calls++;throw Object.assign(new Error('scanner busy'),{code:'EPERM'})},reportReason:line=>reasons.push(line)});
    assert.equal(calls,4,'Windows publication must make exactly four bounded attempts');
    assert.equal(result.ok,false,'exhausted publication must return a named failure');
    assert.match(reasons.join('\n'),/windows-sharing-retry-exhausted.*EPERM/);`)
  assert.equal(result.status, 0)
})

// Windows handle semantics on any host: a directory opens but cannot be fsynced (EPERM, as windows-latest
// reports at syncJournalDirectory), and an append handle cannot be truncated.
const windowsHandles = String.raw`const open=fs.openSync,truncate=fs.ftruncateSync,fsync=fs.fsyncSync,flags=new Map(),directories=new Set();
  fs.openSync=(file,value,...args)=>{const fd=open(file,value,...args);flags.set(fd,value);
    if(fs.statSync(file,{throwIfNoEntry:false})?.isDirectory())directories.add(fd);return fd};
  fs.closeSync=((close)=>(fd)=>{directories.delete(fd);return close(fd)})(fs.closeSync);
  fs.fsyncSync=(fd)=>{
    if(directories.has(fd))throw Object.assign(new Error('Windows cannot fsync a directory descriptor'),{code:'EPERM'});
    return fsync(fd)};`

test('Windows partial-write rollback preserves earlier frames at a nonzero offset', (t) => {
  const f = fixture(t)
  mkdirSync(f.box, { recursive: true })
  fresh(f, String.raw`${windowsHandles}
    fs.ftruncateSync=(fd,size)=>{
      if(flags.get(fd)&fs.constants.O_APPEND)throw Object.assign(new Error('Windows append handle cannot truncate'),{code:'EPERM'});
      return truncate(fd,size)};
    syncBuiltinESMExports();
    const m=await import(${JSON.stringify(moduleUrl('lib/host/launcher-journal.mjs'))});
    const optionsWin={...options,platform:'win32',reportReason:()=>{}};
    const paths={box:${JSON.stringify(f.box)}},seed=m.openLauncherJournal(paths,optionsWin);
    const claimRecord={v:1,type:'claim',name:'1-1-simulated.json',token:'11111111-1111-4111-8111-111111111111',at:options.now};
    const earlier=['claim','printed','done'].map(type=>({...claimRecord,type,name:'1-0-earlier.json'}));
    try {for(const record of earlier)m.appendJournalRecord(seed,record,optionsWin)} finally {m.closeLauncherJournal(seed)}
    const journal=m.openLauncherJournal(paths,optionsWin);
    assert.deepEqual(journal.transactions[0].records,earlier,'earlier frames must be valid before the failing write');
    const prefix=fs.readFileSync(journal.file);
    assert.ok(prefix.length>0,'rollback must start after earlier frames');
    let calls=0;
    try {
      assert.doesNotThrow(()=>m.appendJournalRecord(journal,claimRecord,{...optionsWin,
        journalWrite:(...args)=>{
          if(++calls<3){
            if(calls===1)fs.writeSync(args[0],args[1],args[2],5,args[4]);
            throw Object.assign(new Error('sharing failure'),{code:'EPERM'})}
          return fs.writeSync(...args)}}),
        'simulated Windows claim must survive rollback and retry');
      assert.equal(calls,3,'a transient Windows claim must retry twice');
    } finally {m.closeLauncherJournal(journal)}
    assert.deepEqual(fs.readFileSync(journal.file).subarray(0,prefix.length),prefix,'rollback must preserve earlier frames');
    const reopened=m.openLauncherJournal(paths,optionsWin);
    assert.ok(reopened,'retry must leave a complete journal');
    try {assert.deepEqual(reopened.transactions.flatMap(item=>item.records),[...earlier,claimRecord],'retry must retain earlier frames and one valid claim')}
    finally {m.closeLauncherJournal(reopened)}`)
})

test('G: forced pending-name collision never overwrites either event', (t) => {
  const f = fixture(t), options = { ...f.options, name: () => `${process.pid}-1-forced` }
  events.appendLauncherEvent('delegate', { key: 'A', line: 'A' }, options)
  events.appendLauncherEvent('delegate', { key: 'B', line: 'B' }, options)
  assert.equal(readdirSync(path.join(f.box, 'pending')).length, 2, 'a forced collision must choose a fresh exclusive name')
  const lines = [events.takeLauncherEvent('delegate', f.options)?.line, events.takeLauncherEvent('delegate', f.options)?.line]
  assert.deepEqual(lines.sort(), ['A', 'B'], 'exclusive publication must preserve both payloads')
  assert.equal(events.takeLauncherEvent('delegate', f.options), null)
})

test('a half-written temporary event is invisible to readers', (t) => {
  const f = fixture(t)
  events.appendLauncherEvent('delegate', { key: 'A', line: 'A' }, f.options)
  writeFileSync(path.join(f.box, 'tmp', `${process.pid}-1-torn.tmp`), '{"key":')
  assert.equal(events.takeLauncherEvent('delegate', f.options)?.line, 'A')
  assert.equal(events.takeLauncherEvent('delegate', f.options), null)
})

test('G: two real publishers survive a forced exclusive-name collision', async (t) => {
  const f = fixture(t)
  const body = (key) => `hold();const m=await import(eventUrl);
    const event=m.appendLauncherEvent('delegate',{key:${JSON.stringify(key)},line:${JSON.stringify(key)}},{...options,name:()=> '123-1-forced'});
    assert.equal(event.line,${JSON.stringify(key)},'a colliding publisher must retain its event');`
  const first = await held(t, f, body('A')), second = await held(t, f, body('B'))
  writeFileSync(path.join(f.root, 'release'), 'release')
  await Promise.all([first.ended, second.ended])
  assert.equal(first.child.exitCode, 0); assert.equal(second.child.exitCode, 0)
  const lines = [events.takeLauncherEvent('delegate', f.options)?.line, events.takeLauncherEvent('delegate', f.options)?.line]
  assert.deepEqual(lines.sort(), ['A', 'B'], 'both real publishers must survive without overwriting')
  assert.equal(events.takeLauncherEvent('delegate', f.options), null)
})

test('SIGKILL during a temporary write never publishes torn bytes', async (t) => {
  const f = fixture(t)
  events.appendLauncherEvent('delegate', { key: 'A', line: 'A' }, f.options)
  const publisher = await held(t, f, String.raw`const write=fs.writeFileSync;
    fs.writeFileSync=(file,data,...args)=>{
      if(typeof file==='number'&&String(data).includes('"key":"B"')){write(file,'{"key":"B"');hold()}
      return write(file,data,...args)};
    syncBuiltinESMExports();const m=await import(eventUrl);m.appendLauncherEvent('delegate',{key:'B',line:'B'},options);`)
  publisher.child.kill('SIGKILL'); await publisher.ended
  assert.equal(events.takeLauncherEvent('delegate', f.options)?.line, 'A')
  assert.equal(events.takeLauncherEvent('delegate', f.options), null)
  events.appendLauncherEvent('delegate', { key: 'C', line: 'C' }, f.options)
  assert.equal(events.takeLauncherEvent('delegate', f.options)?.line, 'C')
})

for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
  for (const phase of ['publish', 'claim', 'acknowledge']) {
    for (const transient of [true, false]) {
      test(`Windows ${code} during ${phase}, transient=${transient}`, (t) => {
        const f = fixture(t), reasons = []; let calls = 0
        const options = { ...f.options, platform: 'win32', reportReason: (line) => { reasons.push(line) } }
        const failure = () => { calls++; if (!transient || calls < 3) throw Object.assign(new Error('sharing failure'), { code }) }
        if (phase === 'publish') {
          const result = fresh(f, `const fsLink=fs.linkSync;const m=await import(eventUrl);let calls=0;const reasons=[];
            const result=m.appendLauncherEvent('delegate',{key:'A',line:'A'},{...options,platform:'win32',
              link:(from,to)=>{calls++;if(!${transient}||calls<3)throw Object.assign(new Error('sharing failure'),{code:${JSON.stringify(code)}});fsLink(from,to)},
              reportReason:line=>{reasons.push(line)}});
            assert.equal(calls,${transient ? 3 : 4});
            assert.equal(result.ok!==false,${transient});
            if(!${transient})assert.match(reasons.join(' '),/windows-sharing-retry-exhausted/);`)
          assert.equal(result.status, 0)
          return
        }
        events.appendLauncherEvent('delegate', { key: 'A', line: 'A' }, f.options)
        options.rename = (from, to) => {
          if (phase === 'acknowledge' && to.includes(`${path.sep}done${path.sep}`)) failure()
          renameSync(from, to)
        }
        options.journalWrite = (...args) => {
          if (phase === 'claim' && args[1].includes(Buffer.from('"type":"claim"'))) failure()
          return journalWrite(...args)
        }
        const lines = []
        const event = events.takeLauncherEvent('delegate', { ...options, deliver: (item) => { lines.push(item.line) } })
        assert.equal(calls, transient ? 3 : 4)
        assert.equal(Boolean(event), transient || phase === 'acknowledge')
        assert.equal(lines.length, Number(transient || phase === 'acknowledge'))
        if (!transient) assert.match(reasons.join(' '), /windows-sharing-retry-exhausted/)
      })
    }
  }
}
