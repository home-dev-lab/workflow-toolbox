import { expect, it } from 'vitest'
import { memoryFiles } from './memory-files.js'
import { snapshotMemoryFiles } from './snapshot-memory-files.js'
import { waveGitFixture } from './wave-facts-git-fixture.js'
import { LifecycleGit } from './lifecycle-git-fixture.js'
import { lifecycleSdkFixture } from './lifecycle-sdk-fixture.js'

it('keeps snapshot descriptors, binary bytes and symlink targets distinct', async () => {
  const memory = snapshotMemoryFiles(), { fs, promises } = memory
  fs.mkdirSync('/fixture')
  expect(() => fs.writeFileSync('/missing/file', 'x')).toThrow('ENOENT')
  fs.writeFileSync('/fixture/source', Buffer.from([0, 255, 128, 10]))
  fs.symlinkSync('source', '/fixture/link')
  expect(fs.lstatSync('/fixture/link').isSymbolicLink()).toBe(true)
  expect(fs.realpathSync('/fixture/link')).toBe('/fixture/source')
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
