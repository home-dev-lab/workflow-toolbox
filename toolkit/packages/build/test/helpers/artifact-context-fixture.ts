import * as path from 'node:path'
import { virtualPath } from '../../../../test-support/virtual-path.mjs'
import * as url from 'node:url'
import { expect } from 'vitest'
import { isolatedModule } from './isolated-module.js'
import * as source from '../../../../../plugin/bin/lib/session-start-source.mjs'

const HOOK = new URL('../../../../../plugin/bin/wt-artifact-server-context-hook.mjs', import.meta.url)
const LIB = new URL('../../../../../plugin/bin/lib/artifact-server.mjs', import.meta.url)
const CLI = new URL('../../../../../plugin/bin/wt-artifact-server.mjs', import.meta.url)
type State = { pid: number, port: number, baseUrl: string, remoteUrl: string | null, tailnetDetection: { status: string, reason: string | null }, roots: Array<{ name: string, path: string }> }

function discovery(remoteUrl: string | null) {
  return { version: 'test', pid: 123, port: 48123, baseUrl: 'http://localhost:48123', remoteUrl,
    tailnetDetection: { status: remoteUrl ? 'available' : 'no-tailnet', reason: remoteUrl ? null : 'tailscale reported no IPv4 address' },
    roots: [{ name: 'reports', path: '/fixture/reports' }], startedAt: '2026-01-01T00:00:00.000Z' }
}

export async function artifactContextFixture(remoteUrl: string | null = null, live = true) {
  let state: State | null = live ? discovery(remoteUrl) : null
  let now = 0, stdout = '', stderr = ''
  const calls: unknown[] = []
  const process = { env: { XDG_STATE_HOME: '/fixture/state' }, platform: 'linux', pid: 77, getuid: () => 456,
    argv: ['node', url.fileURLToPath(CLI)], exitCode: undefined as number | undefined,
    stdout: { write: (text: string) => { stdout += text } }, stderr: { write: (text: string) => { stderr += text } } }
  const fs = {
    statSync: (file: string) => {
      expect(file).toBe('/fixture/state/wt-artifact-server/server.json')
      if (!state) throw new Error('absent discovery')
      return { isFile: () => true, mode: 0o600, uid: 456 }
    },
    readFileSync: (file: URL | string, encoding: string) => {
      expect(encoding).toBe('utf8')
      if (file instanceof URL) { expect(file.pathname).toContain('/.claude-plugin/plugin.json'); return '{"version":"test"}' }
      expect(file).toBe('/fixture/state/wt-artifact-server/server.json')
      return JSON.stringify(state)
    },
    realpathSync: (file: string) => { expect(file).toBe('/fixture/reports/report.md'); return file },
  }
  const globals = { process, URL, Buffer, Date: { parse: Date.parse, now: () => now },
    setTimeout: (done: () => void, ms: number) => { expect(ms).toBe(50); now += ms; done() } }
  const lib = await isolatedModule(LIB, artifactImports(fs, calls), globals)
  return contextOperations({ lib, fs, globals, calls, process,
    getState: () => state, setState: (value: State | null) => { state = value },
    output: () => ({ status: process.exitCode ?? 0, stdout, stderr }),
    reset: () => { stdout = ''; stderr = ''; process.exitCode = undefined } })
}

function artifactImports(fs: object, calls: unknown[]) {
  return { 'node:child_process': {}, 'node:crypto': {}, 'node:fs': fs,
    'node:os': { homedir: () => '/fixture/home' }, 'node:path': virtualPath(),
    './lane-supervisor-core.mjs': {}, './host/process-signal-boundary.mjs': {
      retainProcessOwner: (pid: number) => { calls.push(['alive', pid]); expect(pid).toBe(123); return true },
    }, './plugin-options.mjs': {}, './host/artifact-binaries.mjs': {}, './host/adapter.mjs': {} }
}

type Context = {
  lib: object, fs: object, globals: Record<string, unknown>, calls: unknown[],
  process: { argv: string[], exitCode: number | undefined }, getState: () => State | null, setState: (value: State | null) => void,
  output: () => { status: number, stdout: string, stderr: string }, reset: () => void,
}

function contextOperations(f: Context) {
  const probe = async (port: number) => { f.calls.push(['probe', port]); expect(port).toBe(48123); return { kind: 'ours', health: { pid: 123 } } }
  return {
    report: '/fixture/reports/report.md', port: 48123, calls: f.calls,
    setRemote: () => f.setState(discovery('https://fixture.example/artifacts')),
    hook: async (sourceValue?: string) => {
      f.reset()
      const readFileSync = (fd: number, encoding: string) => {
        expect([fd, encoding]).toEqual([0, 'utf8'])
        return JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'fresh-session', ...(sourceValue ? { source: sourceValue } : {}) })
      }
      await isolatedModule(HOOK, { 'node:fs': { readFileSync }, 'node:path': path, 'node:url': url,
        './lib/artifact-server.mjs': { ...f.lib, probeArtifactServer: probe }, './lib/session-start-source.mjs': source }, f.globals)
      return f.output()
    },
    command: async (args: string[]) => {
      f.reset(); f.process.argv = ['node', url.fileURLToPath(CLI), ...args]
      await isolatedModule(CLI, cliImports(f.lib), f.globals)
      return f.output()
    },
  }
}

function cliImports(lib: object) {
  return { 'node:child_process': {}, 'node:crypto': {}, 'node:http': {}, 'node:fs': {}, 'node:fs/promises': {},
    './lib/host/artifact-media.mjs': {},
    './lib/artifact-script-check.mjs': { lockedScriptReason: () => null },
    './lib/host/artifact-script-source.mjs': { readArtifactScriptSource: () => Buffer.from('') },
    'node:path': virtualPath(), 'node:url': url, './lib/artifact-server.mjs': lib,
    './lib/cli-help.mjs': { handleHelpFlag: (args: string[]) => expect(args[0]).toBe('url') },
    './lib/artifact-markdown-title.mjs': {}, './lib/artifact-mermaid.mjs': {}, './lib/host/artifact-assets.mjs': {},
    './lib/artifact-tailnet.mjs': {}, './lib/artifact-tailnet-admission.mjs': {}, './lib/host/procfs.mjs': {},
    './lib/host/adapter.mjs': {}, './lib/host/artifact-control-claim.mjs': {}, './lib/plugin-options.mjs': {},
    './lib/host/process-signal-boundary.mjs': {}, './lib/host/entry-guard.mjs': { isInvokedDirectly: () => true } }
}
