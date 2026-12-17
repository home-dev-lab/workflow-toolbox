// Integration: verify native fs.watch delivery through a real symlink alias and the stdio entry.
import { expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn, type ChildProcess } from '../../test-support/bounded-hook-spawn.mjs'

// Event wait: resolves when the needle arrives, rejects if the child closes first. The test's own
// timeout (the last argument of `it`) is the only deadline.
function outputThrough(child: ChildProcess, needle: string, errors: () => string) {
  return new Promise<string>((resolve, reject) => {
    let output = ''
    const read = (data: Buffer) => {
      output += String(data)
      if (!output.includes(needle)) return
      child.stdout!.off('data', read)
      child.off('close', closed)
      resolve(output)
    }
    const closed = () => {
      child.stdout!.off('data', read)
      reject(new Error(`native watch did not deliver: ${output}; ${errors()}`))
    }
    child.stdout!.on('data', read)
    child.once('close', closed)
  })
}

it.skipIf(process.platform !== 'linux')('delivers an aliased spool wake through the native watcher before any poll', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wake-native-'))
  mkdirSync(join(root, 'canonical'))
  const spool = join(root, 'inbox')
  symlinkSync(join(root, 'canonical'), spool, 'dir')
  const entry = fileURLToPath(new URL('../../../plugin/bin/wt-wake-channel.mjs', import.meta.url))
  const child = spawn(process.execPath, [entry], { env: { HOME: root, WT_WAKE_SPOOL: spool, WT_WAKE_DEBUG: '1', WT_WAKE_POLL_MS: '60000' }, stdio: ['pipe', 'pipe', 'pipe'] })
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()))
  let errors = ''
  child.stderr!.on('data', data => { errors += String(data) })
  try {
    const handshake = outputThrough(child, 'serverInfo', () => errors)
    child.stdin!.write('{"id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}\n{"method":"notifications/initialized"}\n')
    const initialized = await handshake
    const delivered = outputThrough(child, 'notifications/claude/channel', () => errors)
    writeFileSync(join(spool, '.wake.staged'), 'alias wake')
    renameSync(join(spool, '.wake.staged'), join(spool, 'wake.txt'))
    expect((initialized + await delivered).trim().split('\n').map(line => JSON.parse(line))).toEqual([
      { jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-06-18', capabilities: { tools: {}, experimental: { 'claude/channel': {} } }, serverInfo: { name: 'wt-wake-channel', version: '0.1.0' } } },
      { jsonrpc: '2.0', method: 'notifications/claude/channel', params: { content: '<observer source="wt-wake-channel">alias wake</observer>' } },
    ])
    expect(readFileSync(join(spool, 'consumed', 'wake.txt'), 'utf8')).toBe('alias wake')
    expect(errors).toBe(`[wt-wake-channel] watching ${realpathSync.native(spool)}\n`)
  } finally { child.stdin!.end(); child.kill('SIGKILL'); await closed; rmSync(root, { recursive: true, force: true }) }
}, 47000)
