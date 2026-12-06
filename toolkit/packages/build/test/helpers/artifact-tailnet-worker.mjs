import { execFileSync } from 'node:child_process'
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { parentPort, workerData } from 'node:worker_threads'
import { sealArtifactNetwork } from './artifact-network-seal.mjs'

// Test-owned runner: even a product mutation cannot execute a host Tailscale binary.
const { command, barrier, resistant, dns, port } = workerData.fixture
const run = execFileSync
const network = sealArtifactNetwork()
const cells = new Int32Array(barrier)
const post = parentPort.postMessage.bind(parentPort)
parentPort.postMessage = (message) => {
  if (message.detection) {
    Atomics.store(cells, 2, 1)
    post({ ...message, violations: network.violations })
  } else post(message)
}
// Answer a final audit so network attempts made after the detection receipt are still reported.
parentPort.on('message', (message) => { if (message?.audit) post({ audit: [...network.violations] }) })
if (!resistant) Date.now = () => 0
childProcess.execFileSync = (_binary, args, options) => {
  if (args[0] === command) {
    if (resistant) {
      const script = `process.on('SIGTERM', () => {}); console.log(process.pid); setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 8000)`
      // Time only the real child run, so worker startup and recovery work do not consume the kill budget.
      const started = performance.now()
      try { return run(process.execPath, ['-e', script], options) } catch (error) {
        const elapsed = performance.now() - started
        parentPort.postMessage({ error: { signal: error.signal, code: error.code, pid: Number(String(error.stdout).trim()), elapsed } })
        throw error
      }
    }
    parentPort.postMessage({ entered: command })
    Atomics.wait(new Int32Array(barrier), 0, 0)
    Atomics.store(cells, 1, 1)
    parentPort.postMessage({ woke: command })
  }
  if (args[0] === 'ip') {
    if (resistant) throw Object.assign(new Error('fixture failed ip'), { status: 2 })
    return '127.0.0.1'
  }
  if (args[0] === 'status') return JSON.stringify({ Self: { DNSName: `${dns}.` } })
  if (args[0] === 'serve') return `https://${dns}\n|-- /artifacts proxy http://127.0.0.1:${port}\n`
  throw new Error(`unexpected command ${args[0]}`)
}
syncBuiltinESMExports()
await import(workerData.module)
