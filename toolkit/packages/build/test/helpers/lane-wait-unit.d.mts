export function laneWaitResult(args: string[], options: { record?: Record<string, unknown> | null, legacy?: boolean, root: string }): {
  status: number, stdout: string, stderr: string,
}
