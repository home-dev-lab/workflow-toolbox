import { Worker } from 'node:worker_threads'

// A fresh Node realm preserves entry activation and process.exit without a child process.
// Callers supply a sealed fixture environment and an execution deadline, never ambient HOME.
export function runWorkerCli(entryUrl, { argv, env, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(entryUrl, { argv, env, stdout: true, stderr: true, stdin: false })
    let stdout = ''
    let stderr = ''
    let error
    let timedOut = false
    worker.stdout.on('data', chunk => { stdout += chunk })
    worker.stderr.on('data', chunk => { stderr += chunk })
    worker.on('error', cause => { error = cause })
    const timer = setTimeout(() => {
      timedOut = true
      void worker.terminate()
    }, timeoutMs)
    worker.once('exit', status => {
      clearTimeout(timer)
      if (timedOut) return reject(new Error(`Worker CLI exceeded ${timeoutMs}ms: ${entryUrl}`))
      if (error) return reject(error)
      resolve({ status, stdout, stderr, exited: worker.threadId === -1 })
    })
  })
}
