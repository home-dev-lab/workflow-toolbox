import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'

export function laneHostDir(worktree: string) {
  return join(dirname(worktree), 'host-state')
}

export function ensureLaneHostDir(worktree: string) {
  const dir = join(dirname(worktree), 'host-state')
  mkdirSync(dir, { recursive: true })
  return dir
}
