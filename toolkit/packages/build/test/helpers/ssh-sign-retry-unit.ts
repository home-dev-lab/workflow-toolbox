import { EventEmitter } from 'node:events'
import { fileURLToPath } from 'node:url'
// @ts-expect-error shared runtime source-function adapter
import { sourceFunctions } from '../../../../test-support/source-functions.mjs'

const source = fileURLToPath(new URL('../../../../../plugin/bin/lib/host/wt-ssh-sign-retry.mjs', import.meta.url))
const names = ['signingOption', 'stdinOperands', 'signingArguments', 'mirrorExit', 'passThrough', 'forwardInput', 'signAttempt', 'sign']
const payload = Buffer.from([0, 255, 13, 10, 120])
type Call = { args: string[]; input: string }

function retryState() {
  const calls: Call[] = [], stdout: Buffer[] = [], stderr: Buffer[] = [], delays: number[] = []
  const signals: [number, string][] = []
  const stdin = Object.assign(new EventEmitter(), {
    readableEnded: false, unpipe() {}, pause() {},
    pipe(destination: { write(bytes: Buffer): void; end(): void }) {
      stdin.emit('data', payload)
      destination.write(payload)
      stdin.readableEnded = true
      destination.end()
    },
  })
  const process = {
    platform: 'linux', on() {}, removeListener() {},
    pid: 42, exitCode: undefined as number | undefined,
    kill: (pid: number, signal: string) => { signals.push([pid, signal]) },
    stdout: { write: (bytes: Buffer) => stdout.push(Buffer.from(bytes)) },
    stderr: { write: (bytes: Buffer | string) => stderr.push(Buffer.from(bytes)) },
    stdin,
  }
  return { process, calls, stdout, stderr, delays, signals }
}

function retrySpawn(args: string[], failures: number, message: string, state: ReturnType<typeof retryState>) {
  const { process, calls } = state
  return (executable: string, received: string[], options: unknown) => {
    if (executable !== '/sealed/ssh-keygen' || JSON.stringify(received) !== JSON.stringify(args)
      || !['{"stdio":["pipe","pipe","pipe"]}', '{"stdio":"inherit"}'].includes(JSON.stringify(options))) throw Error('unexpected spawn')
    const child = signingChild(received, calls, failures, message)
    if (JSON.stringify(options) === '{"stdio":"inherit"}') {
      child.stdout.on('data', process.stdout.write)
      child.stderr.on('data', process.stderr.write)
      child.stdin.write(payload)
      child.stdin.end()
    }
    return child
  }
}

export async function retryInvocation(args: string[], failures = 0, message = 'No private key found for public key', supplied?: string) {
  const { process, calls, stdout, stderr, delays, signals } = retryState()
  const spawn = retrySpawn(args, failures, message, { process, calls, stdout, stderr, delays, signals })
  const functions = sourceFunctions(source, names, {
    process, spawn, ATTEMPTS: 2, RETRY_MS: 1000,
    AGENT_FAILURES: ['No private key found', 'communication with agent failed', 'agent refused', 'agent not present'],
    delay: async (ms: number) => { delays.push(ms) },
  }, supplied)
  const signing = functions.signingArguments(args) as boolean
  if (signing) await functions.sign('/sealed/ssh-keygen', args)
  else {
    functions.passThrough('/sealed/ssh-keygen', args)
    await Promise.resolve()
  }
  return { status: process.exitCode, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), calls, delays, signals, signing }
}

function signingChild(args: string[], calls: Call[], failures: number, message: string) {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter; stderr: EventEmitter;
    stdin: EventEmitter & { write(bytes: Buffer): void; end(): void; destroy(): void };
  }
  child.stdout = new EventEmitter(); child.stderr = new EventEmitter()
  const chunks: Buffer[] = []
  child.stdin = Object.assign(new EventEmitter(), {
    write: (bytes: Buffer) => { chunks.push(bytes) }, destroy() {},
    end: () => {
      calls.push({ args: [...args], input: Buffer.concat(chunks).toString('base64') })
      queueMicrotask(() => {
        const failed = calls.length <= failures
        child.stdout.emit('data', failed ? Buffer.from('FAILED-OUTPUT') : Buffer.from([83, 73, 71, 0, 255, 10]))
        child.stderr.emit('data', failed ? Buffer.from(message + '\n') : Buffer.from([79, 75, 0, 255, 10]))
        child.emit('close', failed ? 23 : 0, null)
      })
    },
  })
  return child
}
