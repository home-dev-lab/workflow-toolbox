export function inProcessCli(url: URL, options: {
  args?: string[], modules: Record<string, unknown>, globals?: Record<string, unknown>,
  env?: Record<string, string | undefined>, platform?: string, source?: string, cwd?: string,
}): { status: number, stdout: string, stderr: string, exports: Record<string, (...args: unknown[]) => unknown> }
