type Result = { status: number; stdout: string; stderr?: string; cwd?: string }

export function fakeGit(responses: Record<string, Result>) {
  const calls: Array<{ args: string[]; options: Record<string, unknown> }> = []
  const run = (command: string, args: string[], options: Record<string, unknown>) => {
    if (command !== 'git') throw new Error(`unexpected binary: ${command}`)
    calls.push({ args: [...args], options })
    const result = responses[JSON.stringify(args)]
    if (!result) throw new Error(`unscripted git call: ${JSON.stringify(args)}`)
    if (result.cwd !== undefined && result.cwd !== options.cwd) throw new Error(`unexpected cwd: ${String(options.cwd)}`)
    return { status: result.status, stdout: result.stdout, stderr: result.stderr ?? '', signal: null, pid: 42, output: [] }
  }
  return { run, calls }
}
