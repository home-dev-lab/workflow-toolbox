// Integration: real worker races verify atomic rename and hard-link publication across threads.
import { afterEach, expect, it } from 'vitest'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
// @ts-expect-error shipped host adapter has no declaration
import { readThrottle } from '../../../../plugin/bin/lib/delegate-wake.mjs'
// @ts-expect-error shipped host adapter has no declaration
import { claimDecision, hasDecision } from '../../../../plugin/bin/lib/host/delegate-wake-decisions.mjs'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function directory() {
  const root = mkdtempSync(join(tmpdir(), 'wake-race-')); roots.push(root); return root
}

function worker<T>(moduleUrl: string, script: string, data: Record<string, string>) {
  return new Promise<T>((resolve, reject) => {
    const child = new Worker(`const { parentPort, workerData } = require('node:worker_threads');
      import(workerData.moduleUrl).then(module => { ${script} }).catch(error => parentPort.postMessage(error.message))`,
    { eval: true, workerData: { moduleUrl, ...data } })
    child.once('message', resolve); child.once('error', reject)
  })
}

it('concurrent writers leave one complete throttle document and no shared temporary name', async () => {
  const file = join(directory(), 'race.json')
  const moduleUrl = new URL('../../../../plugin/bin/lib/delegate-wake.mjs', import.meta.url).href
  const run = (key: string) => worker<null>(moduleUrl,
    'parentPort.postMessage(module.writeThrottle(workerData.file, { [workerData.key]: { count: 1, lastEmittedAt: 1 } }))', { file, key })
  expect(await Promise.all([run('one'), run('two')])).toEqual([null, null])
  expect(Object.keys(readThrottle(file).state)).toHaveLength(1)
  expect(readdirSync(join(file, '..')).filter((name) => name.endsWith('.tmp'))).toEqual([])
})

it('concurrent immutable claim writers publish exactly one complete decision', async () => {
  const dir = join(directory(), 'decisions')
  const moduleUrl = new URL('../../../../plugin/bin/lib/host/delegate-wake-decisions.mjs', import.meta.url).href
  const run = () => worker<boolean>(moduleUrl, "parentPort.postMessage(module.claimDecision(workerData.dir, 'orphan:event'))", { dir })
  expect((await Promise.all([run(), run()])).sort()).toEqual([false, true])
  expect(hasDecision(dir, 'orphan:event')).toBe(true)
  expect(claimDecision(dir, 'ack:aowner1234567')).toBe(true)
  expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([])
  expect(readdirSync(dir)).toHaveLength(2)
})
