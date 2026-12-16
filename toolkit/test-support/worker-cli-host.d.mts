export interface WorkerCliResult {
  status: number
  stdout: string
  stderr: string
  exited: boolean
}
export function runWorkerCli(entryUrl: URL, options: {
  argv: string[]
  env: NodeJS.ProcessEnv
  timeoutMs: number
}): Promise<WorkerCliResult>
