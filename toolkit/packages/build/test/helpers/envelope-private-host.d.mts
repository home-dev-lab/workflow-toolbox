export const process: { execPath: string; env: NodeJS.ProcessEnv }
export const Date: DateConstructor
export function spawnSync(binary: string, args: string[], options: {
  encoding: string; env?: NodeJS.ProcessEnv
}): { status: number; signal: null; stdout: string; stderr: string }
export function realFilesPath<P = typeof import('node:path')>(hostPath?: P): P
