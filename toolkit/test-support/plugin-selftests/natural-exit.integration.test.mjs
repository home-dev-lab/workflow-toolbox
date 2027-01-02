// integration: verify real pipe drainage and owned stdin closure at the process boundary.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { test } from 'node:test'

const source = new URL('../../../plugin/bin/lib/', import.meta.url)
const helper = new URL('./natural-exit.mjs', source).href
const cliCases = [
  ['../wt-opencode-json-extractor.mjs', [], 1, /Unknown usage/],
  ['../wt-pilot-models.mjs', ['--help'], 0, /Usage:/],
  ['../wt-lane-consent-check.mjs', ['--unknown'], 2, /unknown option|unknown flag/],
  ['../../skills/lesson-harvest/scripts/harvest-lessons.mjs', [], 1, /usage:/],
]

function collect(script, leaveOpen) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const chunks = []
    const errors = []
    const timeout = setTimeout(() => child.kill('SIGKILL'), 25_000)
    child.stdout.on('data', (chunk) => {
      chunks.push(chunk)
      child.stdout.pause()
      setTimeout(() => child.stdout.resume(), 2)
    })
    child.stderr.on('data', (chunk) => errors.push(chunk))
    child.on('error', reject)
    child.on('close', (code, signal) => {
      clearTimeout(timeout)
      child.stdin.destroy()
      resolve({ code, signal, output: Buffer.concat(chunks), error: Buffer.concat(errors).toString() })
    })
    child.stdin.on('error', () => {})
    if (leaveOpen) child.stdin.write('ready\n')
    else child.stdin.end('ready\n')
  })
}

for (const leaveOpen of [false, true]) {
  test(`natural exit drains 200 kB with stdin ${leaveOpen ? 'open' : 'closed'}`, { timeout: 30_000 }, async () => {
    const finish = process.env.WT_EXIT_RED_PROOF === '1' ? 'process.exit(7)' : 'naturalExit(7, process.stdin)'
    const script = `import { naturalExit } from ${JSON.stringify(helper)};
      process.stdin.once('data', () => {
        process.stdout.write('x'.repeat(200_000));
        ${finish};
      });`
    const result = await collect(script, leaveOpen)
    assert.equal(result.signal, null, result.error)
    assert.equal(result.code, 7, result.error)
    assert.equal(result.output.length, 200_000, 'every output byte must reach the slow reader')
    assert.equal(result.output.toString(), 'x'.repeat(200_000))
  })
}

for (const [file, args, code, message] of cliCases) {
  test(`${file} preserves early-return status and output`, { timeout: 30_000 }, async () => {
    const url = new URL(file, source)
    const script = `process.argv = ['node', ${JSON.stringify(url.pathname)}, ...${JSON.stringify(args)}];
      await import(${JSON.stringify(url.href)});`
    const result = await collect(script, true)
    assert.equal(result.signal, null)
    assert.equal(result.code, code, result.error)
    assert.match(result.output.toString() + result.error, message)
    if (file.includes('pilot-models')) assert.doesNotMatch(result.output.toString(), /pilot=/)
  })
}
