// Integration: verify symlink traversal rules using real directory entries, not a simulated filesystem.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { expect, it } from 'vitest'
import { planTsLaunch } from '../../../../plugin/bin/lib/host/ts-language-server.mjs'

it('never enters a symbolic link during the sub-folder search on the real file system', () => {
  const root = mkdtempSync(join(tmpdir(), 'wt-tsls-link-'))
  try {
    const outside = join(root, 'outside')
    const workspace = join(root, 'w')
    for (const dir of [join(outside, 'node_modules', 'typescript', 'lib'), workspace]) mkdirSync(dir, { recursive: true })
    writeFileSync(join(outside, 'node_modules', 'typescript', 'lib', 'tsserver.js'), '')
    writeFileSync(join(outside, 'node_modules', 'typescript', 'package.json'), '{"name":"typescript","version":"5.9.3"}')
    symlinkSync(outside, join(workspace, 'linked'), 'junction')
    const bin = join(root, 'bin')
    const cli = join(bin, 'node_modules', 'typescript-language-server', 'lib', 'cli.mjs')
    mkdirSync(dirname(cli), { recursive: true })
    writeFileSync(cli, '')
    if (process.platform === 'win32') writeFileSync(join(bin, 'typescript-language-server.cmd'), '@rem npm shim fixture\r\n')
    else symlinkSync(cli, join(bin, 'typescript-language-server'))
    const seams = { env: { PATH: bin, Path: bin }, execPath: join(root, 'node', 'bin', 'node'), home: join(root, 'home'), cwd: join(root, 'cwd') }
    expect(planTsLaunch({ rootPath: workspace }, seams)).toMatchObject({ status: 'refused' })
    mkdirSync(join(workspace, 'project'))
    symlinkSync(join(outside, 'node_modules'), join(workspace, 'project', 'node_modules'), 'junction')
    expect(planTsLaunch({ rootPath: workspace }, seams)).toMatchObject({ backend: 'typescript-language-server', tsserverPath: join(workspace, 'project', 'node_modules', 'typescript', 'lib', 'tsserver.js') })
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('returns a protocol refusal when neither backend is reachable', () => {
  const launcher = new URL('../../../../plugin/bin/wt-tsls.mjs', import.meta.url)
  const isolate = `data:text/javascript,Object.defineProperty(process, 'execPath', { value: ${JSON.stringify(join(tmpdir(), 'wt-tsls-no-node', 'bin', 'node'))} })`
  const result = spawnSync(process.execPath, ['--import', isolate, fileURLToPath(launcher)], { input: frame({ id: 0, method: 'initialize', params: {} }), env: { PATH: '' }, timeout: 30_000 })
  expect(result.stdout.toString()).toContain('"retry":false')
  expect(result.stderr.toString()).toContain('wt-tsls:')
})

const frame = (value: object) => {
  const body = JSON.stringify({ jsonrpc: '2.0', ...value })
  return Buffer.from(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
}

it('replays coalesced frames verbatim and flushes a last child response before mirroring its exit code', () => {
  const root = mkdtempSync(join(tmpdir(), 'wt-tsls-child-'))
  try {
    const bin = join(root, 'bin')
    const cli = join(bin, 'node_modules', 'typescript-language-server', 'lib', 'cli.mjs')
    mkdirSync(join(bin, 'node_modules', 'typescript-language-server', 'lib'), { recursive: true })
    const reply = frame({ id: 0, result: { capabilities: {} } })
    writeFileSync(cli, `let bytes = Buffer.alloc(0); process.stdin.on('data', chunk => { bytes = Buffer.concat([bytes, chunk]) }); process.stdin.on('end', () => { process.stderr.write('received:' + bytes.toString('hex') + '\\n'); process.stdout.write(Buffer.from('${reply.toString('hex')}', 'hex'), () => process.exit(7)) })`)
    if (process.platform === 'win32') writeFileSync(join(bin, 'typescript-language-server.cmd'), '@rem npm shim fixture\r\n')
    else symlinkSync(cli, join(bin, 'typescript-language-server'))
    const workspace = join(root, 'w')
    mkdirSync(join(workspace, 'node_modules', 'typescript', 'lib'), { recursive: true })
    writeFileSync(join(workspace, 'node_modules', 'typescript', 'lib', 'tsserver.js'), '')
    writeFileSync(join(workspace, 'node_modules', 'typescript', 'package.json'), '{"name":"typescript","version":"5.9.3"}')
    const input = Buffer.concat([frame({ id: 0, method: 'initialize', params: { rootPath: workspace } }), frame({ method: 'initialized' })])
    const launcher = new URL('../../../../plugin/bin/wt-tsls.mjs', import.meta.url)
    const result = spawnSync(process.execPath, [fileURLToPath(launcher)], { input, env: { PATH: bin, SystemRoot: process.env.SystemRoot }, timeout: 30_000 })
    expect(result.stdout).toEqual(reply)
    expect(result.stderr.toString()).toContain(`received:${input.toString('hex')}`)
    expect(result.status).toBe(7)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
