export function runQualityFixture(root: string, args: string[], env: NodeJS.ProcessEnv): Promise<{
  status: number
  stdout: string
  stderr: string
}>
