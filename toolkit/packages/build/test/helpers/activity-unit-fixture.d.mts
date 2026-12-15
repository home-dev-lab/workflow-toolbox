export function activityFixture(paths?: typeof import('node:path')): {
  files: { writeFileSync(file: string, value: string): void },
  directory(): string, dataDir(options: { withStore?: boolean, withLog?: boolean, worktreePath: string }): string,
  alive: boolean,
}
export function activityResult(fixture: ReturnType<typeof activityFixture>, args: string[], platform?: string, source?: string): {
  exitCode: number, json: { dataDirSupported?: boolean, dataDirReason?: string, worktrees?: Array<{
    storeReadable: boolean, storeUnreadableReason: string | null, logReadable: boolean,
    logUnreadableReason: string | null, currentSubTask: string | null,
    session: { tokensInput: number, tokensTotal: number } | null,
    process: { alive: boolean | 'unknown' }, stall: { verdict: string },
  }> },
}
