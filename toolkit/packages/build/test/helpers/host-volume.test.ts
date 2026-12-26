import { describe, expect, it, vi } from 'vitest'
import { createFsFromVolume, Volume } from 'memfs'
import { posix } from 'node:path'
import { hostDirectory, hostSpelling, isUnder, onHostVolume, refuseRenameOverOpenFile } from '../../../../test-support/host-volume.mjs'
import { lotMemoryFiles } from './lot-memory-files.js'
import { windowsPath } from './windows-path-model.js'

// GitHub's Windows runners check the repository out on `D:` and keep the temporary directory on `C:`.
const windows = windowsPath('D:\\a\\workflow-toolbox\\workflow-toolbox')

describe('a memory volume answers paths as its host spells them', () => {
  it('gives a fixture directory the drive of the working directory on Windows and changes nothing on POSIX', () => {
    expect(hostDirectory('/tmp', windows)).toBe('D:\\tmp')
    expect(windows.resolve(hostDirectory('/tmp', windows), 'x')).toBe(windows.join(hostDirectory('/tmp', windows), 'x'))
    expect(hostDirectory('/tmp', posix)).toBe('/tmp')
  })

  it.each([
    ['C:\\Users\\me\\link', '/Users/me/target', 'C:\\Users\\me\\target'],
    ['/tmp/link', '/tmp/target', 'D:\\tmp\\target'],
    ['C:\\tmp\\x', 'D:/other/y', 'D:\\other\\y'],
  ])('spells the volume answer about %s on its drive', (asked, answer, expected) => {
    expect(hostSpelling(asked, answer, windows)).toBe(expected)
    expect(hostSpelling(asked, answer, posix)).toBe(answer)
  })

  it('recognises a checked-in file written with either separator, and no sibling directory', () => {
    const root = 'D:\\a\\repository'
    expect(isUnder(root, 'D:\\a\\repository\\plugin\\x.mjs', windows)).toBe(true)
    expect(isUnder(root, 'D:/a/repository/plugin/x.mjs', windows)).toBe(true)
    expect(isUnder(root, root, windows)).toBe(true)
    expect(isUnder(root, 'D:\\a\\repository-copy\\x.mjs', windows)).toBe(false)
    expect(isUnder(root, 'C:\\a\\repository\\x.mjs', windows)).toBe(false)
    expect(isUnder('/a/repository', '/a/repository-copy/x', posix)).toBe(false)
  })

  it('answers realpath, copy and execute-bit calls as Windows does, and leaves a POSIX volume alone', () => {
    const realpathSync = Object.assign(vi.fn(() => '/tmp/real'), { native: vi.fn() })
    const calls = { realpathSync, cpSync: vi.fn(), accessSync: vi.fn() }
    const files = onHostVolume({ ...calls } as unknown as typeof import('node:fs'), windows)
    expect(files.realpathSync('D:\\tmp\\link')).toBe('D:\\tmp\\real')
    expect(files.realpathSync.native('C:\\tmp\\link')).toBe('C:\\tmp\\real')
    files.cpSync('C:\\tmp\\from', 'C:\\tmp\\new\\to', { recursive: true })
    expect(calls.cpSync).toHaveBeenCalledWith('/tmp/from', '/tmp/new/to', { recursive: true })
    files.accessSync('C:\\tmp\\file', 5)
    expect(calls.accessSync).toHaveBeenCalledWith('C:\\tmp\\file', 4)
    const untouched = { ...calls }
    expect(onHostVolume(untouched, posix)).toEqual(calls)
  })
})

it.each([true, false])('refuses a rename over an open file only on Windows (%s)', (isWindows) => {
  const files = refuseRenameOverOpenFile(createFsFromVolume(Volume.fromJSON({ '/new': 'new', '/target': 'old' })), isWindows)
  const fd = files.openSync('/target', 'r')
  const publish = () => files.renameSync('/new', '/target')
  if (isWindows) expect(publish).toThrow(/EPERM/)
  else expect(publish).not.toThrow()
  files.closeSync(fd)
  if (isWindows) publish()
  expect(files.readFileSync('/target', 'utf8')).toBe('new')
})

// `C:\…` and `\…` name the same entries as `/…`, whatever the runner: the lifecycle double must not key them by its cwd.
it('stores, links, renames and removes entries named with Windows paths', () => {
  const { fs, links } = lotMemoryFiles()
  fs.mkdirSync('\\fixture\\work', { recursive: true })
  fs.writeFileSync('D:\\fixture\\work\\from', 'text')
  fs.renameSync('D:\\fixture\\work\\from', '\\fixture\\work\\to')
  expect(fs.readFileSync('/fixture/work/to', 'utf8')).toBe('text')
  expect(fs.existsSync('/fixture/work/from')).toBe(false)
  fs.symlinkSync('/fixture/work', 'C:\\fixture\\alias')
  expect([...links.keys()]).toEqual(['/fixture/alias'])
  expect(fs.lstatSync('/fixture/alias').isSymbolicLink()).toBe(true)
  expect(fs.readFileSync('\\fixture\\alias\\to', 'utf8')).toBe('text')
  fs.rmSync('D:\\fixture\\alias')
  expect(fs.existsSync('/fixture/alias')).toBe(false)
  expect(fs.existsSync('/fixture/work/to')).toBe(true)
})
