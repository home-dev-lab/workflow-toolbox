import { execFileSync } from 'node:child_process'

export function runAdmissionSelftest(file, pattern, execute = execFileSync) {
  try {
    return execute(process.execPath, ['--test', ...(pattern ? ['--test-name-pattern', pattern] : []), file],
      { encoding: 'utf8', timeout: 180_000 })
  } catch (error) {
    throw new Error(`admission selftest failed: ${file}\nstatus=${error.status} signal=${error.signal}\nstdout:\n${error.stdout ?? ''}\nstderr:\n${error.stderr ?? ''}`, { cause: error })
  }
}

// Exit precedes pipe drainage. Assertions on captured diagnostics need close.
export const childClosed = (child) => new Promise((resolve, reject) => {
  child.once('error', reject)
  child.once('close', resolve)
})

export function legacyHeadScript({ lib, root, queued, acquired, release }) {
  return `import fs from 'node:fs';
const { acquireSuiteLock, releaseSuiteLock } = await import(${JSON.stringify(lib)});
const clock=Date.now();Date.now=()=>clock;
const lease = await acquireSuiteLock({root:${JSON.stringify(root)},priority:'P0',waitS:120,staleS:120,pollMs:10,argv:['fixture'],env:{},onQueuePlace:()=>{fs.writeFileSync(${JSON.stringify(queued)},'queued');while(!fs.existsSync(${JSON.stringify(queued + '.resume')}))Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10)}});
fs.writeFileSync(${JSON.stringify(acquired)},'acquired');
await new Promise(resolve=>{const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(release)})){clearInterval(timer);resolve()}},10)});
releaseSuiteLock(lease,{exit:0});`
}

export async function requestMemoryStop({ read, watch, advance, wait }) {
  const state = read()
  const leaseId = state.holders[0].leaseId
  advance(Math.max(Date.now(), (state.lastStopConfirmedAt ?? 0) + 5001))
  await wait(() => {
    watch()
    return read().holders.some((holder) => holder.leaseId === leaseId && holder.stop?.cause === 'memory-pressure')
  }, 'memory stop must be published before waiting for a retry')
}
