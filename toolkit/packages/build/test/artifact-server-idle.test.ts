import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import * as files from 'node:fs'
import { tmpdir } from 'node:os'
import * as paths from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it, vi } from 'vitest'
// @ts-expect-error runtime .mjs helper shipped by the plugin has no TypeScript declaration
import * as library from '../../../../plugin/bin/lib/artifact-server.mjs'
import { isolatedModule } from './helpers/isolated-module.js'

type Service = {
  noLiveSince: number | null
  discovery: object | undefined
  shuttingDown: boolean
  shutdown: (reason: string) => Promise<void>
  scanRegistrations: () => Promise<void>
  registrations: Map<string, { live: boolean, deadAt: number | null }>
}
type ServiceConstructor = new (options: { now: () => number, pidStatus: () => string }) => Service
const temporaryDirs: string[] = []
const SERVER = new URL('../../../../plugin/bin/wt-artifact-server.mjs', import.meta.url)
const GRACE = 500

afterEach(() => {
  vi.unstubAllEnvs()
  for (const dir of temporaryDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function serviceConstructor() {
  const exports = await isolatedModule(SERVER, {
    'node:child_process': {}, 'node:crypto': { randomUUID: () => 'idle-fixture' }, 'node:http': {},
    'node:fs': files, 'node:fs/promises': {}, 'node:path': paths, 'node:url': { fileURLToPath },
    './lib/artifact-server.mjs': { ...library, detectTailscale: () => ({}) },
    './lib/cli-help.mjs': {}, './lib/artifact-markdown-title.mjs': {}, './lib/artifact-mermaid.mjs': {},
    './lib/artifact-script-check.mjs': {}, './lib/host/artifact-script-source.mjs': {},
    './lib/host/artifact-assets.mjs': {}, './lib/artifact-tailnet.mjs': {}, './lib/host/procfs.mjs': {},
    './lib/host/artifact-media.mjs': {},
    './lib/artifact-tailnet-admission.mjs': { ArtifactTailnetAdmission: class {} },
    './lib/host/adapter.mjs': {}, './lib/host/artifact-control-claim.mjs': {},
    './lib/plugin-options.mjs': { resolveWorkflowToolboxOption: () => ({ value: '0.5' }) },
    './lib/host/process-signal-boundary.mjs': {}, './lib/host/entry-guard.mjs': { isInvokedDirectly: () => false },
  }, { process, Date: class extends Date { static override now(): never { throw new Error('real clock forbidden') } } })
  return (exports as { ArtifactService: ServiceConstructor }).ArtifactService
}

async function fixture() {
  const root = mkdtempSync(paths.join(tmpdir(), 'wt-artifact-idle-'))
  temporaryDirs.push(root)
  vi.stubEnv('XDG_STATE_HOME', root)
  vi.stubEnv('WT_ARTIFACT_SERVER_TEST_MODE', '0')
  const state = { now: 10_000, status: 'running' }
  const Constructor = await serviceConstructor()
  const now = vi.fn(() => state.now)
  const pidStatus = vi.fn(() => state.status)
  const service = new Constructor({ now, pidStatus })
  const shutdown = vi.fn<Service['shutdown']>(async () => { service.shuttingDown = true })
  service.shutdown = shutdown
  service.discovery = undefined // No listener or discovery publication is needed for the sweep.
  const registration = paths.join(library.artifactRegistrationsDir(), 'idle.json')
  writeFileSync(registration, JSON.stringify({ pid: 4242, roots: [], deny: [],
    startedAt: '2026-01-01T00:00:00.000Z' }), { mode: 0o600 })
  return { state, service, shutdown, registration, now, pidStatus }
}

  it('[V3-idle-registration] keeps a live idle registration up across scans far past grace', async () => {
    const flow = await fixture()
    for (const advance of [0, GRACE * 10, GRACE * 100, GRACE * 1_000]) {
      flow.state.now += advance
      await flow.service.scanRegistrations()
      expect(flow.shutdown, 'a live idle registration must never shut down').not.toHaveBeenCalled()
    }
    expect(flow.service.noLiveSince).toBeNull()
    expect(flow.service.registrations.get('idle.json')?.live).toBe(true)
    expect(flow.now).toHaveBeenCalledTimes(5) // Constructor plus one read per scan.
    expect(flow.pidStatus).toHaveBeenCalledTimes(4)
    expect(flow.pidStatus).toHaveBeenLastCalledWith(4242, { expectedIdentity: null, diagnostic: expect.any(Function) })
  })

  it('[V3-last-deregistration] shuts down at the next scan after clean removal without advancing time', async () => {
    const flow = await fixture()
    await flow.service.scanRegistrations()
    expect(flow.shutdown).not.toHaveBeenCalled()
    rmSync(flow.registration)
    await flow.service.scanRegistrations()
    expect(flow.shutdown, 'clean removal must shut down at the next scan').toHaveBeenCalledExactlyOnceWith('idle')
    expect(flow.state.now).toBe(10_000)
    expect(flow.service.registrations.size).toBe(0)
  })

  it('retains a dead registration until the exact grace boundary', async () => {
    const flow = await fixture()
    await flow.service.scanRegistrations()
    flow.state.status = 'gone'
    await flow.service.scanRegistrations()
    expect(flow.service.registrations.get('idle.json')?.deadAt).toBe(10_000)
    flow.state.now += GRACE - 1
    await flow.service.scanRegistrations()
    expect(flow.shutdown, 'a dead registration must receive the full grace').not.toHaveBeenCalled()
    expect(existsSync(flow.registration)).toBe(true)
    flow.state.now += 1
    await flow.service.scanRegistrations()
    expect(flow.shutdown).toHaveBeenCalledExactlyOnceWith('idle')
    expect(existsSync(flow.registration)).toBe(false)
    expect(flow.service.registrations.size).toBe(0)
  })
