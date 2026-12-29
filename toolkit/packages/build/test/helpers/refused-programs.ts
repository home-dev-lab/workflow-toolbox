const launchers = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'] as const

/** The double's reply to one start, or undefined to refuse it. */
export type ProgramAnswer = (launcher: string, program: string, args: readonly string[]) => unknown

/**
 * A `node:child_process` that starts nothing. A start the test did not foresee is recorded, then refused with an error.
 * Some callers catch that error and fall back, so a test also checks that `refused` stayed empty.
 */
export function refusedPrograms(answer: ProgramAnswer = () => undefined) {
  const refused: string[] = []
  const launch = (launcher: string) => (program: unknown, args: unknown) => {
    const argv = Array.isArray(args) ? args.map(String) : []
    const reply = answer(launcher, String(program), argv)
    if (reply !== undefined) return reply
    const line = [String(program), ...argv].join(' ')
    refused.push(line)
    throw new Error(`program start refused: ${line}`)
  }
  return { refused, childProcess: Object.fromEntries(launchers.map((name) => [name, launch(name)])) }
}
