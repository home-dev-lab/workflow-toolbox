import { expect, it } from 'vitest'
import { memoryFiles } from './memory-files.js'
import { snapshotMemoryFiles } from './snapshot-memory-files.js'
import { waveGitFixture } from './wave-facts-git-fixture.js'
import { LifecycleGit } from './lifecycle-git-fixture.js'
import { lifecycleSdkFixture } from './lifecycle-sdk-fixture.js'
import { posix, win32, resolve } from 'node:path'

it.each([memoryFiles, snapshotMemoryFiles])('finds filesystem entries across POSIX, rooted Windows and drive paths (%s)', create => {
  const { fs } = create()
  fs.mkdirSync(posix.join('/', 'fixture'))
  const spellings = [posix.join('/', 'fixture', 'x'), win32.join('D:\\', 'fixture', 'x'), win32.join('\\', 'fixture', 'x')]
  for (const file of spellings) {
    fs.writeFileSync(file, file)
    for (const lookup of spellings) expect(fs.readFileSync(lookup, 'utf8')).toBe(file)
  }
})

it('finds lifecycle repositories across POSIX, rooted Windows and drive paths', () => {
  const memory = memoryFiles(), git = new LifecycleGit(memory, {})
  memory.fs.mkdirSync('/fixture')
  git.run('git', ['init'], { cwd: posix.join('/', 'fixture') })
  for (const cwd of [win32.join('D:\\', 'fixture'), win32.join('\\', 'fixture')]) {
    expect(git.run('git', ['rev-list'], { cwd })).toBe('0\n')
  }
})

it('finds wave repositories and committed bytes across host path spellings', () => {
  const memory = memoryFiles(), git = waveGitFixture(memory.fs, memory.entries)
  git.execFileSync('git', ['init', posix.join('/', 'fixture', 'repo')])
  memory.fs.writeFileSync(win32.join('D:\\', 'fixture', 'repo', 'x'), 'cross-host bytes')
  git.execFileSync('git', ['commit'], { cwd: win32.join('\\', 'fixture', 'repo') })
  expect(git.execFileSync('git', ['show', 'HEAD:x'], { cwd: win32.join('D:\\', 'fixture', 'repo') })).toBe('cross-host bytes')
})

it('finds snapshot links and descriptors across host path spellings', async () => {
  const { fs, promises } = snapshotMemoryFiles()
  fs.mkdirSync('/fixture')
  fs.writeFileSync(posix.join('/', 'fixture', 'x'), 'linked bytes')
  fs.symlinkSync('x', win32.join('D:\\', 'fixture', 'link'))
  expect(fs.lstatSync(posix.join('/', 'fixture', 'link')).isSymbolicLink()).toBe(true)
  expect(fs.readFileSync(win32.join('\\', 'fixture', 'link'), 'utf8')).toBe('linked bytes')
  const handle = await promises.open(win32.join('D:\\', 'fixture', 'x'), 0) as { fd: number; close: () => Promise<void> }
  expect(fs.realpathSync(`/proc/self/fd/${handle.fd}`)).toBe(resolve('/fixture/x'))
  await handle.close()
})

it('keeps snapshot descriptors, binary bytes and symlink targets distinct', async () => {
  const memory = snapshotMemoryFiles(), { fs, promises } = memory
  fs.mkdirSync('/fixture')
  expect(() => fs.writeFileSync('/missing/file', 'x')).toThrow('ENOENT')
  fs.writeFileSync('/fixture/source', Buffer.from([0, 255, 128, 10]))
  fs.symlinkSync('source', '/fixture/link')
  expect(fs.lstatSync('/fixture/link').isSymbolicLink()).toBe(true)
  expect(fs.realpathSync('/fixture/link')).toBe(resolve('/fixture/source'))
  const input = await promises.open('/fixture/source', 0) as { read: (bytes: Buffer) => Promise<{ bytesRead: number }>; close: () => Promise<void> }
  const bytes = Buffer.alloc(4)
  expect(await input.read(bytes)).toEqual({ bytesRead: 4 })
  expect(bytes).toEqual(Buffer.from([0, 255, 128, 10]))
  expect(await input.read(bytes)).toEqual({ bytesRead: 0 })
  await input.close()
})

it('scripts wave Git repository identity and rejects unknown commands', () => {
  const memory = memoryFiles(); memory.fs.mkdirSync('/fixture')
  const git = waveGitFixture(memory.fs, memory.entries)
  git.execFileSync('git', ['init', '/fixture/repo'])
  memory.fs.writeFileSync('/fixture/repo/source.txt', 'base')
  git.execFileSync('git', ['-C', '/fixture/repo', 'commit', '-m', 'base'])
  expect(git.execFileSync('git', ['-C', '/fixture/repo', 'rev-parse', 'HEAD'])).toBe('0000000000000000000000000000000000000001\n')
  expect(() => git.execFileSync('git', ['-C', '/fixture/repo', 'unexpected'])).toThrow('unscripted git read')
  expect(git.calls.map(call => call[1])).toEqual([
    ['init', '/fixture/repo'], ['-C', '/fixture/repo', 'commit', '-m', 'base'],
    ['-C', '/fixture/repo', 'rev-parse', 'HEAD'], ['-C', '/fixture/repo', 'unexpected'],
  ])
})

it('retains lifecycle commit trees while selected snapshots follow changed bytes', () => {
  const memory = memoryFiles(); memory.fs.mkdirSync('/fixture')
  const git = new LifecycleGit(memory, {})
  git.run('git', ['init'], { cwd: '/fixture' })
  memory.fs.writeFileSync('/fixture/source.txt', 'base\n')
  git.run('git', ['add', '.'], { cwd: '/fixture' }); git.run('git', ['commit'], { cwd: '/fixture' })
  memory.fs.appendFileSync('/fixture/source.txt', 'changed\n')
  git.run('git', ['read-tree', 'HEAD'], { cwd: '/fixture' })
  git.run('git', ['add'], { cwd: '/fixture', input: 'source.txt\0' })
  const tree = git.run('git', ['write-tree'], { cwd: '/fixture' }).trim()
  expect(git.run('git', ['diff', '--binary', '1'.padStart(40, '0'), tree, '--'], { cwd: '/fixture' })).toBe('diff --git a/source.txt b/source.txt\n+changed\n')
  expect(git.run('git', ['rev-list'], { cwd: '/fixture' })).toBe('1\n')
})

it('registers SDK handlers by their public tool names without running them eagerly', async () => {
  const calls: unknown[] = []
  const tool = lifecycleSdkFixture.tool('transition', 'fixture', {}, args => { calls.push(args); return 'accepted' })
  const server = lifecycleSdkFixture.createSdkMcpServer({ tools: [tool] })
  expect(calls).toEqual([])
  expect(await server.instance._registeredTools.transition!.handler({ phase: 'discovery' })).toBe('accepted')
  expect(calls).toEqual([{ phase: 'discovery' }])
})
