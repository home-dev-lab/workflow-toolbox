import { spawnSync, type SpawnSyncOptionsWithStringEncoding, type SpawnSyncReturns } from 'node:child_process'

/** Only a local checkout with mechanically demonstrated missing ancestry may skip. */
export function historySkipReason(root: string, ci: string | undefined, start: ProbeSpawn = spawnSync): string | null {
  if (ci) return null
  const options = { cwd: root, encoding: 'utf8' as const }
  const shallow = start('git', ['rev-parse', '--is-shallow-repository'], options)
  if (shallow.status === 0 && shallow.stdout.trim() === 'true') return 'local shallow clone has incomplete history'
  const history = start('git', ['rev-list', '--parents', '--max-count=3', 'HEAD'], options)
  if (history.status !== 0) return null
  const commits = history.stdout.trim().split('\n')
  const rootCommit = commits.at(-1) ?? ''
  if (commits.length > 2 || !/^[0-9a-f]{40,64}$/.test(rootCommit)) return null
  return `local history-free repository: HEAD ancestry has ${commits.length} commit(s), ending at a parentless root`
}

type ProbeResult = Pick<SpawnSyncReturns<string>, 'status' | 'signal' | 'error' | 'stdout' | 'stderr'>
type ProbeSpawn = (command: string, args: string[], options: SpawnSyncOptionsWithStringEncoding) => ProbeResult

/** Relay output until waitpid observes the child exiting, independently of stdin or master EOF. */
export const PTY_HELPER_SCRIPT = `import os, select, sys

pid, master = os.forkpty()
if pid == 0:
    os.execvp(sys.argv[1], sys.argv[1:])

def read_output(timeout):
    try:
        if select.select([master], [], [], timeout)[0]:
            return os.read(master, 65536)
    except OSError:
        return b''
    return None

master_open = True
while True:
    waited, status = os.waitpid(pid, os.WNOHANG)
    if waited == pid:
        break
    if master_open:
        data = read_output(0.05)
        if data:
            sys.stdout.buffer.write(data)
            sys.stdout.buffer.flush()
        elif data == b'':
            master_open = False
    else:
        select.select([], [], [], 0.05)

while master_open:
    data = read_output(0)
    if not data:
        break
    sys.stdout.buffer.write(data)
    sys.stdout.buffer.flush()
os.close(master)
sys.exit(os.WEXITSTATUS(status) if os.WIFEXITED(status) else 1)
`

export function spawnDiagnostics(result: ProbeResult): string {
  return `status=${result.status} signal=${result.signal} error=${(result.error as NodeJS.ErrnoException | undefined)?.code ?? 'none'} stdout=${result.stdout} stderr=${result.stderr}`
}

export function ptyUnavailableReason(result: ProbeResult): string | null {
  if (result.status === 0 && !result.signal && !result.error && result.stdout.includes('PTY READY')) return null
  return `python3 POSIX forkpty controlling-terminal probe failed: ${spawnDiagnostics(result)}`
}

/** A capability deadline, not a sleep: run the same PTY wrapper around a trivial /dev/tty child. */
export function probePty(env: NodeJS.ProcessEnv, platform = process.platform, start: ProbeSpawn = spawnSync): string | null {
  if (platform === 'win32') return 'POSIX PTY and /dev/tty are unavailable on Windows'
  const child = 'require("fs").closeSync(require("fs").openSync("/dev/tty","r"));if(!process.stdin.isTTY||!process.stdout.isTTY)process.exit(1);process.stdout.write("PTY READY")'
  return ptyUnavailableReason(start('python3', ['-c', PTY_HELPER_SCRIPT, process.execPath, '-e', child], {
    env, encoding: 'utf8', timeout: 5000,
  }))
}
