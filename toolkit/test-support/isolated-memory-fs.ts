import { join } from 'node:path'
import { agentMemoryFs } from '../packages/build/test/helpers/agent-memory-fs.js'
import { hostDirectory } from './host-volume.mjs'

// Add directory entries, byte reads and synthetic mtimes to the shared filesystem.
// No operation falls through to the host filesystem.
export function isolatedMemoryFs() {
  const mtimes = new Map<string, number>()
  function readFileSync(file: string, encoding: string): string
  function readFileSync(file: string): Buffer
  function readFileSync(file: string, encoding?: string): string | Buffer {
    const text = agentMemoryFs.readFileSync(file, 'utf8')
    return encoding ? text : Buffer.from(text)
  }
  const statSync = (file: string) => ({
    ...agentMemoryFs.statSync(file), mtimeMs: mtimes.get(file) ?? 1_800_000_000_000,
  })
  const readdirSync = (file: string, options?: { withFileTypes?: boolean }) => {
    const names = agentMemoryFs.readdirSync(file).sort()
    return options?.withFileTypes ? names.map(name => ({
      name, ...agentMemoryFs.lstatSync(join(file, name)),
    })) : names
  }
  return { ...agentMemoryFs, readFileSync, statSync, readdirSync,
    writeFileSync: (file: string, text: string | Buffer) => agentMemoryFs.writeFileSync(file, text.toString()),
    utimesSync: (file: string, _atime: number, mtime: number) => { mtimes.set(file, mtime * 1000) },
    // The shared filesystem removes a tree on its own: the node:fs options are accepted and ignored.
    rmSync: (...args: [file: string, options?: { recursive?: boolean; force?: boolean }]) => agentMemoryFs.rmSync(args[0]),
    tmpdir: () => hostDirectory('/fixtures/temporary'),
  }
}
