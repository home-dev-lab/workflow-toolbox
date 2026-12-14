import type * as fs from 'node:fs'
export const files: typeof fs
export const process: { env: NodeJS.ProcessEnv; platform: NodeJS.Platform; execPath: string; getuid: () => number }
export const Date: DateConstructor
export function setNow(value: number): void
export function spawnSync(binary: string, args: string[], options: {
  env?: NodeJS.ProcessEnv; cwd?: string; encoding: string; input?: string; timeout?: number
}): { status: number; stdout: string; stderr: string }
export function finalTextIsDeliveredByHarness(payload: unknown): boolean
export function workflowRunDirForTranscript(transcript: string, readdir?: unknown, agentId?: string): string | null
