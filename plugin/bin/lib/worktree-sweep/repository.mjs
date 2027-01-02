import { readFileSync, realpathSync, statSync, sweepPlatform } from '../host/worktree-sweep-io.mjs'
import path from 'node:path'

// An unrecognised layout always falls back to Git; this is only a per-run key.
export function commonRepository(file, { platform = sweepPlatform() } = {}) {
  try {
    const marker = path.join(file, '.git')
    let dir = marker
    if (!statSync(marker).isDirectory()) {
      const match = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(readFileSync(marker, 'utf8'))
      if (!match) return null
      dir = path.resolve(file, match[1])
    }
    try { dir = path.resolve(dir, readFileSync(path.join(dir, 'commondir'), 'utf8').trim()) }
    catch (error) { if (error.code !== 'ENOENT') return null }
    const canonical = platform === 'win32' ? realpathSync.native(dir) : realpathSync(dir)
    return platform === 'win32' ? canonical.toLowerCase() : canonical
  } catch { return null }
}
