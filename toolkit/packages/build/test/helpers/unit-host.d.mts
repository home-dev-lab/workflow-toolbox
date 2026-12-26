export interface UnitHost {
  fs: typeof import('node:fs')
  path: typeof import('node:path')
  clock: { value: number }
  process: {
    env: NodeJS.ProcessEnv
    argv: string[]
    platform: string
    cwd(): string
    exitCode: number
    exit(code: number): void
  }
  cache: Map<string, { exports: object }>
  stdout: unknown[]
  stderr: unknown[]
  spawn: unknown
  run(source: string, globals?: Record<string, unknown>): unknown
  load(file: string): Record<string, (...args: unknown[]) => unknown>
}
export function unitHost(options?: { fs?: unknown; nativeFs?: typeof import('node:fs'); env?: NodeJS.ProcessEnv; clock?: { value: number } }): UnitHost
export function replaceSource(file: string, source: string): void
export function runEntry(host: UnitHost, file: string, input?: string, argv?: string[]): { status: number; stdout: string; stderr: string }
