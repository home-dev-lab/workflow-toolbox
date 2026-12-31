// A separate thread can release the synchronous pruning call without relying on elapsed time.
export const FENCE_WORKER_RELEASE = `
  import { workerData, parentPort } from 'node:worker_threads'
  import fs from 'node:fs'
  import path from 'node:path'
  import { fileEvent } from ${JSON.stringify(new URL('../../../../test-support/file-event.mjs', import.meta.url).href)}
  const [release, shared] = workerData
  const waiting = fileEvent(path.dirname(release), () => fs.existsSync(release), { description: release })
  parentPort.postMessage('ready')
  await waiting.promise.finally(waiting.close)
  Atomics.store(new Int32Array(shared), 0, 1)
  Atomics.notify(new Int32Array(shared), 0)
`
