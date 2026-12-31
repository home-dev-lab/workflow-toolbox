import { afterEach, expect, it } from 'vitest'
import { posix, win32 } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { virtualPath } from '../../../test-support/virtual-path.mjs'
import { files } from '../../../test-support/virtual-file-operations.mjs'
// @ts-expect-error test-only in-process adapter
import { runPlugin } from '../../../test-support/in-process-plugin.mjs'
import { isolatedModule } from './helpers/isolated-module.js'
import * as url from 'node:url'
import * as source from '../../../../plugin/bin/lib/session-start-source.mjs'

const root = '/virtual/platform-contract'
afterEach(() => files.rmSync(root, { recursive: true, force: true }))

it.each([posix, win32])('resolves caller spellings before dirname traversal and path-derived keys ($sep)', (native) => {
  files.mkdirSync(root)
  const entry = `${root}/entry.mjs`
  files.writeFileSync(entry, `import path from 'node:path';
    const value = path.resolve(process.argv[2]);
    process.stdout.write(JSON.stringify([value, path.dirname(value), path.basename(value), value.replace(/[^A-Za-z0-9-]/g, '-')]))`)
  const result = runPlugin(entry, { args: [native.join('Z:/virtual/project', 'nested')] })
  expect(JSON.parse(result.stdout)).toEqual(['/virtual/project/nested', '/virtual/project', 'nested', '-virtual-project-nested'])
})

it('keeps relative fixture resolution on the supplied cwd and reads native-spelled files', () => {
  files.mkdirSync(`${root}/nested`, { recursive: true })
  files.writeFileSync(`${root}/nested/data`, 'fixture bytes')
  files.writeFileSync(`${root}/entry.mjs`, `import { readFileSync } from 'node:fs'; import path from 'node:path';
    process.stdout.write(readFileSync(path.resolve('nested', 'data'), 'utf8'))`)
  expect(runPlugin(`${root}/entry.mjs`, { cwd: win32.join('Z:/', root) }).stdout).toBe('fixture bytes')
})

it('preserves real Windows source paths while fixture joins, relative paths and keys stay POSIX', async () => {
  const module = await isolatedModule(new URL('../../../test-support/virtual-path.mjs', import.meta.url),
    { 'node:path': win32 }, {}) as { virtualPath: typeof virtualPath }
  const path = module.virtualPath(() => '/virtual', 'Z:\\checkout\\plugin\\')
  expect(path.join('Z:\\checkout\\plugin\\bin', 'entry.mjs')).toBe('Z:\\checkout\\plugin\\bin\\entry.mjs')
  expect(path.resolve('Z:\\checkout\\plugin\\bin', '../lib')).toBe('Z:\\checkout\\plugin\\lib')
  expect(path.join('Z:\\virtual\\state', 'notices.json')).toBe('/virtual/state/notices.json')
  expect(path.relative('Z:\\virtual\\state', '/virtual/state/notices.json')).toBe('notices.json')
})

it('keeps real repository metadata and source-dependent imports usable', () => {
  files.mkdirSync(root)
  files.writeFileSync(`${root}/entry.mjs`, `import { dirname, join } from 'node:path'; import { fileURLToPath } from 'node:url';
    process.stdout.write(join(dirname(fileURLToPath(import.meta.url)), 'sibling.mjs'))`)
  expect(runPlugin(`${root}/entry.mjs`).stdout).toBe(`${root}/sibling.mjs`)
  const entry = fileURLToPath(new URL('../../../../plugin/bin/wt-autonomy-arm.mjs', import.meta.url))
  expect(runPlugin(entry, { env: { XDG_STATE_HOME: root, CLAUDE_CODE_SESSION_ID: 'fixture' },
    args: ['--project', win32.join('Z:/', root, 'project')] }).stdout).toContain('AUTONOMY MANDATE: armed')
  expect(files.existsSync(`${root}/wt-queue-gate/engine--virtual-platform-contract-project.json`)).toBe(true)
})

it('resolves nested scanner commands using the native source basename on Windows', async () => {
  let spawned: ((binary: string, args: string[], options: object) => unknown) | undefined
  const unitHost = () => {
    const host = { fs: { mkdirSync: () => {} }, process: { stdout: { on: () => {} } }, cache: new Map(), root: 'Z:\\checkout',
      load: () => ({}), spawn: undefined as typeof spawned }
    Object.defineProperty(host, 'spawn', { set: (value: typeof spawned) => { spawned = value } })
    return host
  }
  await isolatedModule(new URL('./helpers/hook-unit-host.mjs', import.meta.url), {
    'node:path': win32, 'node:url': { fileURLToPath, pathToFileURL },
    './unit-host.mjs': { unitHost, runEntry: () => ({ status: 0 }) },
    './unit-host-clock.mjs': { fixedDate: () => Date, NOW: 0 },
  }, { URL })
  expect(spawned).toBeTypeOf('function')
  expect(() => spawned?.('/node', ['Z:\\checkout\\plugin\\bin\\wt-spawn-registry-scan.mjs'],
    { encoding: 'utf8', timeout: 10_000 })).not.toThrow()
})

it('keeps artifact discovery and CLI fixture data POSIX with a Windows source-path module', async () => {
  const fixture = await isolatedModule(new URL('./helpers/artifact-context-fixture.ts', import.meta.url), {
    'node:path': win32, 'node:url': url, vitest: { expect },
    '../../../../test-support/virtual-path.mjs': { virtualPath },
    './isolated-module.js': { isolatedModule },
    '../../../../../plugin/bin/lib/session-start-source.mjs': source,
  }, { URL, Buffer }) as { artifactContextFixture: typeof import('./helpers/artifact-context-fixture.js').artifactContextFixture }
  const f = await fixture.artifactContextFixture('https://fixture.example/artifacts')
  expect((await f.hook()).stdout).toContain('Artifact server is running')
  expect(await f.command(['url', f.report, '--remote'])).toEqual({
    status: 0, stdout: 'https://fixture.example/artifacts/reports/report.md\n', stderr: '',
  })
})

it('keeps a sibling whose spelling shares the source-root prefix on the fixture volume', async () => {
  const module = await isolatedModule(new URL('../../../test-support/virtual-path.mjs', import.meta.url),
    { 'node:path': win32 }, {}) as { virtualPath: typeof virtualPath }
  const path = module.virtualPath(() => '/virtual', 'Z:\\checkout\\plugin\\')
  expect(path.resolve('relative')).toBe('/virtual/relative')
  expect(path.join('Z:\\checkout\\plugin-extra', 'entry.mjs')).toBe('/checkout/plugin-extra/entry.mjs')
})
