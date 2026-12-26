// Integration: independent OS processes must exclude their own lock family while static and exclusive families overlap.
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'

it('six mixed processes exclude their own family over twenty rounds and observe cross-family overlap', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wt-static-processes-'))
  const lockUrl = new URL('../../../../plugin/bin/lib/suite-lock.mjs', import.meta.url).href
  const env = { WT_SUITE_LEASE: '', WT_SUITE_LOCK: '1', WT_SUITE_LOCK_DIR: root, WT_SUITE_LOCK_BROKER: '', WT_SUITE_LOCK_PRIORITY: 'P1', WT_SUITE_LOCK_STATIC_LANE: '1', HOME: root }
  const source = `import {acquireSuiteLock,releaseSuiteLock} from ${JSON.stringify(lockUrl)}; import {writeFileSync,rmSync,existsSync,appendFileSync} from 'node:fs'; const root=process.env.WT_SUITE_LOCK_DIR; const kind=process.argv[1]; for(let i=0;i<20;i++){const lease=await acquireSuiteLock({root,static:kind==='static',light:kind==='light',pollMs:5});const family=kind==='static'?'static':'exclusive';const marker=root+'/'+family;writeFileSync(marker,'1',{flag:'wx'});if(existsSync(root+'/'+(family==='static'?'exclusive':'static')))appendFileSync(root+'/overlap','1');await new Promise(r=>setTimeout(r,5+Math.random()*15));rmSync(marker);releaseSuiteLock(lease);}`
  try {
    const outcomes = await Promise.all(['exclusive', 'light', 'static', 'exclusive', 'light', 'static'].map((kind) => new Promise<string>((resolve) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', source, kind], { env })
      let stderr = ''
      child.stderr.on('data', (chunk) => { stderr += String(chunk) })
      child.once('exit', (code) => resolve(code === 0 ? '' : stderr))
    })))
    expect(outcomes, 'no EEXIST overlap in exclusive or static critical sections').toEqual(['', '', '', '', '', ''])
    expect(existsSync(join(root, 'overlap')), 'static and exclusive overlapped').toBe(true)
  } finally { rmSync(root, { recursive: true, force: true }) }
}, 60_000)
