import { EventEmitter } from 'node:events'
export const probeProcesses: Map<number, { cwd: string, marker: string }>
export function fixtureProcess(cwd: string, paths?: typeof import('node:path')): { child: EventEmitter, marker: string }
export function probeResult(args: string[], wrapper?: boolean, overrides?: Record<string, unknown>): {
  exitCode: number, json: {
    cwdSupported?: boolean, pidsSupported?: boolean,
    worktrees?: Array<{ worktree: string, status: string, matchedPids: number[] }>,
    unattributed?: Array<{ pid: number, cwd: string, ppid: number | null, argsTruncated: string | null }>,
  },
}
