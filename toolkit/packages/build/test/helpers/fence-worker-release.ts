// A separate thread can release the synchronous pruning call without relying on elapsed time.
export const FENCE_WORKER_RELEASE = `
  import { workerData, parentPort } from 'node:worker_threads'
  import fs from 'node:fs'
  import path from 'node:path'
  const [release, shared] = workerData
  const inspect = () => {
    if (!fs.existsSync(release)) return
    Atomics.store(new Int32Array(shared), 0, 1)
    Atomics.notify(new Int32Array(shared), 0)
    watcher.close()
  }
  const watcher = fs.watch(path.dirname(release), inspect)
  inspect()
  parentPort.postMessage('ready')
`
