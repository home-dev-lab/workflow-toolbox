// The announced shell command must run through the real hook, discovery, HTTP probe and CLI entry.
import { spawn, spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { createServer } from 'node:http'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { sealedPluginCliEnv } from './helpers/sealed-plugin-cli-env.js'

it.each([false, true])('executes the hook announcement without CLAUDE_PLUGIN_ROOT through the real shell (aliased temp: %s)', async (alias) => {
  const fixture = contextRoot(alias)
  const root = realpathSync(fixture.root)
  const server = createServer((_request, response) => response.end(JSON.stringify({
    service: 'workflow-toolbox-artifact-server', version: 'test', pid: process.pid,
    uid: process.getuid?.() ?? userInfo().username, port: (server.address() as { port: number }).port, registeredSessions: 1,
  })))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const { port } = server.address() as { port: number }
    mkdirSync(join(root, 'wt-artifact-server')); mkdirSync(join(root, 'reports'))
    const report = join(root, 'reports/report.md'); writeFileSync(report, '# report')
    const discovery = join(root, 'wt-artifact-server/server.json')
    writeFileSync(discovery, JSON.stringify({ version: 'test', pid: process.pid, port, baseUrl: `http://localhost:${port}`,
      remoteUrl: 'https://fixture.example/artifacts', roots: [{ name: 'reports', path: join(root, 'reports') }], startedAt: '2026-01-01T00:00:00.000Z' }))
    chmodSync(discovery, 0o600)
    const env = sealedPluginCliEnv(root, { XDG_STATE_HOME: root, CLAUDE_PLUGIN_ROOT: undefined })
    const announcement = await hookAnnouncement(env)
    const command = /run (node .+?) and hand over/.exec(announcement)?.[1]
    expect(command).toBeDefined()
    const result = spawnSync(String(command).replace('<absolute-file-path>', report), { encoding: 'utf8', shell: true, env })
    expect([result.status, result.stdout, result.stderr]).toEqual([0, 'https://fixture.example/artifacts/reports/report.md\n', ''])
  } finally {
    server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve()))
    fixture.cleanup()
  }
})

function contextRoot(alias: boolean) {
  const parent = mkdtempSync(join(tmpdir(), 'artifact-context-entry-'))
  const target = join(parent, 'canonical'); mkdirSync(target)
  const temporary = join(parent, 'alias')
  if (alias) symlinkSync(target, temporary, 'junction')
  return { root: mkdtempSync(join(alias ? temporary : target, 'state-')),
    cleanup: () => rmSync(parent, { recursive: true, force: true }) }
}

function hookAnnouncement(env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    const hook = fileURLToPath(new URL('../../../../plugin/bin/wt-artifact-server-context-hook.mjs', import.meta.url))
    const child = spawn(process.execPath, [hook], { env, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    child.stdout.on('data', (chunk) => { stdout += String(chunk) })
    child.stderr.on('data', (chunk) => { stderr += String(chunk) })
    child.on('error', reject)
    child.on('close', (code) => {
      expect([code, stderr]).toEqual([0, ''])
      resolve(JSON.parse(stdout).hookSpecificOutput.additionalContext)
    })
    child.stdin.end('{"hook_event_name":"SessionStart","session_id":"fixture"}')
  })
}
