// Integration: real process lifetime, pipe drainage, and owned handles are the contract.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const padding = 'x'.repeat(200_000)

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'wt-natural-program-'))
  const preload = join(root, 'output.mjs')
  writeFileSync(preload, `
    for (const stream of [process.stdout, process.stderr]) {
      const write = stream.write.bind(stream);
      stream.write = (chunk, ...args) => write('x'.repeat(200000) + chunk, ...args);
    }
  `)
  return { root, preload }
}

function slowCollect(stream, chunks) {
  stream.on('data', (chunk) => {
    chunks.push(chunk)
    stream.pause()
    setTimeout(() => stream.resume(), 5)
  })
}

function run(file, args, options) {
  return new Promise((resolve) => {
    const started = performance.now()
    const child = spawn(process.execPath, ['--import', pathToFileURL(options.preload).href,
      fileURLToPath(new URL(file, import.meta.url)), ...args], {
      cwd: options.root, env: { PATH: process.env.PATH, HOME: options.root,
        CLAUDE_CONFIG_DIR: options.root, XDG_STATE_HOME: options.root,
        WT_WAKE_SPOOL: join(options.root, 'spool') }, stdio: ['pipe', 'pipe', 'pipe'],
    })
    const output = []
    const errors = []
    let error = null
    const timer = setTimeout(() => child.kill('SIGKILL'), 4000)
    child.on('error', (value) => { error = value })
    child.stdin.on('error', () => {})
    slowCollect(child.stdout, output)
    slowCollect(child.stderr, errors)
    if (options.closedReader) child.stdout.destroy()
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      child.stdin.destroy()
      resolve({ code, signal, error, output: Buffer.concat(output).toString(),
        stderr: Buffer.concat(errors).toString(), durationMs: performance.now() - started })
    })
    if (options.leaveOpen) child.stdin.write(options.input)
    else child.stdin.end(options.input)
  })
}

const programs = [
  ['tool with help', '../wt-opencode-envelope.mjs', ['--help'], '', 0, /Exit code:.*\n$/],
  ['hook with child', '../wt-registry-heartbeat-hook.mjs', [], '{"session_id":"synthetic"}\n', 0, /^\{\}$/],
  ['channel with timer', '../wt-wake-channel.mjs', [],
    JSON.stringify({ id: 1, method: 'initialize', params: { protocolVersion: 'test' } }) + '\n', 0, /"id":1.*\n$/],
  ['tool refusal', '../wt-report-findings-check.mjs', [], '', 2, /<report.md>\n$/],
]

for (const [kind, file, args, input, code, ending] of programs) {
  test(`${kind} drains its answer and ends`, { timeout: 10_000 }, async () => {
    const options = fixture()
    try {
      const result = await run(file, args, { ...options, input })
      console.log(JSON.stringify({ kind, bytes: result.output.length + result.stderr.length,
        code: result.code, signal: result.signal, durationMs: result.durationMs }))
      assert.equal(result.error, null)
      assert.equal(result.signal, null, 'program must end before the deadline')
      assert.equal(result.code, code)
      const answer = result.output + result.stderr
      assert.ok(answer.startsWith(padding), 'output prefix must arrive')
      assert.match(answer.slice(padding.length), ending, 'complete answer must reach the slow reader')
      assert.equal(answer.split(padding).length, 2, 'exactly one answer must be written')
    } finally { rmSync(options.root, { recursive: true, force: true }) }
  })
}

for (const input of ['{}\n', 'invalid\n']) {
  test(`heartbeat ends with stdin left open: ${input.trim()}`, { timeout: 10_000 }, async () => {
    const options = fixture()
    try {
      const result = await run('../wt-registry-heartbeat-hook.mjs', [], { ...options, input, leaveOpen: true })
      assert.equal(result.error, null)
      assert.equal(result.signal, null, 'hook must end with stdin left open')
      assert.equal(result.code, 0)
      assert.deepEqual(JSON.parse(result.output.slice(padding.length)), {})
      assert.equal(result.stderr, '')
    } finally { rmSync(options.root, { recursive: true, force: true }) }
  })
}

for (const [kind, file, args, input] of programs.slice(0, 3)) {
  test(`${kind} ends with a closed reader`, { timeout: 10_000 }, async () => {
    const options = fixture()
    try {
      const result = await run(file, args, { ...options, input, closedReader: true })
      console.log(JSON.stringify({ kind, reader: 'closed', bytes: result.output.length,
        code: result.code, signal: result.signal, durationMs: result.durationMs }))
      assert.equal(result.error, null)
      assert.equal(result.signal, null)
      assert.equal(result.code, 0)
    } finally { rmSync(options.root, { recursive: true, force: true }) }
  })
}

test('heartbeat drains and ends in forty sequential runs', { timeout: 60_000 }, async () => {
  const options = fixture()
  try {
    for (let index = 0; index < 40; index++) {
      const result = await run('../wt-registry-heartbeat-hook.mjs', [], { ...options, input: '{}\n', leaveOpen: true })
      assert.equal(result.error, null)
      assert.equal(result.signal, null, `run ${index} must end before the deadline`)
      assert.equal(result.code, 0)
      assert.equal(result.output, padding + '{}')
    }
  } finally { rmSync(options.root, { recursive: true, force: true }) }
})

test('envelope keeps its failure code with a closed reader', { timeout: 10_000 }, async () => {
  const options = fixture()
  try {
    const result = await run('../wt-opencode-envelope.mjs', ['missing.json', '--dir', options.root], {
      ...options, input: '', closedReader: true })
    assert.equal(result.signal, null)
    assert.equal(result.code, 2, result.stderr.slice(-300))
  } finally { rmSync(options.root, { recursive: true, force: true }) }
})
