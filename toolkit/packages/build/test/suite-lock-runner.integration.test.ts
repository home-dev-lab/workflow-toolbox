import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { sealedPluginCliEnv } from './helpers/sealed-plugin-cli-env.js'

const runner = fileURLToPath(new URL('../../../../plugin/bin/wt-suite-lock-run.mjs', import.meta.url))
function launch(root: string, script: string) {
  const child = spawn(process.execPath, [runner, process.execPath, '-e', script], {
    env: sealedPluginCliEnv(root, { WT_SUITE_LOCK: '1', WT_SUITE_LEASE: '', WT_SUITE_LOCK_BROKER: '', WT_SUITE_LOCK_DIR: root }),
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stdout = '', stderr = ''
  const ready = new Promise<void>((resolve) => child.stdout.once('data', () => resolve()))
  const waiting = new Promise<void>((resolve) => child.stderr.on('data', (chunk) => {
    stderr += chunk; if (stderr.includes('waiting for suite lock:')) resolve()
  }))
  child.stdout.on('data', (chunk) => { stdout += chunk })
  const done = new Promise((resolve) => child.once('close', resolve))
  return { child, ready, waiting, done, stdout: () => stdout, stderr: () => stderr }
}

// Integration purpose: the real runner owns the lease and serializes two child processes.
it('takes the suite lock itself while the child runs, and a second runner waits for it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'runner-handshake-'))
  const first = launch(root, 'process.stdin.resume(); process.stdout.write("ready"); process.stdin.once("data", () => process.exit(0))')
  let second: ReturnType<typeof launch> | undefined
  try {
    await first.ready
    expect(JSON.parse(readFileSync(join(root, 'lock.d/holder.json'), 'utf8')).pid).toBe(first.child.pid)
    second = launch(root, 'process.stdout.write("second ran")')
    await second.waiting
    expect(second.stdout()).toBe('')
    expect(JSON.parse(readFileSync(join(root, 'lock.d/holder.json'), 'utf8')).pid).toBe(first.child.pid)
    first.child.stdin.end('release')
    expect(await first.done).toBe(0)
    expect(await second.done).toBe(0)
    expect(second.stderr()).toMatch(/waiting for suite lock: position 1 of 1, holder pid \d+ /)
    expect(second.stdout()).toBe('second ran')
  } finally {
    first.child.stdin.end('release'); second?.child.kill('SIGTERM')
    await first.done; if (second) await second.done
    rmSync(root, { recursive: true, force: true })
  }
})
