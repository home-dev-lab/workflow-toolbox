// integration: Node timer references must permit a real process to exit with a sampler or held lease.
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const hostUrl = process.env.SUITE_RESOURCE_HOST_MODULE ?? new URL('../../plugin/bin/lib/host/suite-lock-resources.mjs', import.meta.url).href
const lockUrl = process.env.SUITE_RESOURCE_LOCK_MODULE ?? new URL('../../plugin/bin/lib/suite-lock.mjs', import.meta.url).href
const row = (pid, ppid, cpuMs, memMiB) => ({ pid, ppid, identity: `${pid}:birth`, cpuMs, memMiB })
const scratch = () => mkdtempSync(join(tmpdir(), 'wt-resources-'))

function runChild(source, timeout = 3000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', source], { stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stderr.on('data', (chunk) => { output += chunk })
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('sampler kept event loop alive after job exit')) }, timeout)
    child.once('error', reject)
    child.once('exit', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve()
      else reject(new Error(`child exit ${code}: ${output}`))
    })
  })
}

async function timerStops() {
  await runChild(`import { createSuiteResourceSampler } from ${JSON.stringify(hostUrl)};
    const sampler = createSuiteResourceSampler({readTree: async()=>({processes:[${JSON.stringify(row(1, 0, 0, 1))}]}), intervalMs:10});
    await sampler.ready; sampler.stop();`)
}

async function heldLeaseTimerExits() {
  const root = scratch()
  try {
    await runChild(`import assert from 'node:assert/strict';
      import { acquireSuiteLock } from ${JSON.stringify(lockUrl)};
      import { createSuiteResourceSampler } from ${JSON.stringify(hostUrl)};
      let initial;
      await acquireSuiteLock({root:${JSON.stringify(root)},env:{},argv:['held-fixture'],
        resourceSampler:()=>createSuiteResourceSampler({schedule:callback=>(initial=setTimeout(callback,10000)),
          readTree:async()=>({processes:[${JSON.stringify(row(1, 0, 0, 1))}]})})});
      assert.equal(initial.hasRef(),false,'initial census timer must be unrefed while a lease is held');`)
  } finally { rmSync(root, { recursive: true, force: true }) }
}

async function firstCensusIsImmediate() {
  await runChild(`import assert from 'node:assert/strict';
    import {createSuiteResourceSampler} from ${JSON.stringify(hostUrl)};
    let sampler;
    await new Promise(resolve=>{
      const deadline=setTimeout(()=>assert.fail('short job must be observed before the first one-second tick'),900);
      sampler=createSuiteResourceSampler({readTree:async()=>{
        clearTimeout(deadline);resolve();return {processes:[${JSON.stringify(row(1, 0, 0, 1))}]};
      }});
    });sampler.stop();`)
}

export const resourceTimerCases = [['sampler stops and lets the event loop exit', timerStops],
  ['held lease sampler timer never keeps the child alive', heldLeaseTimerExits],
  ['first census runs asynchronously before the one-second tick', firstCensusIsImmediate]]

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const [name, run] of resourceTimerCases) {
    try { await run(); console.log(`PASS ${name} EXIT=0`) }
    catch (error) { console.error(`FAIL ${name} EXIT=1\n${error.stack}`); process.exitCode = 1 }
  }
}
