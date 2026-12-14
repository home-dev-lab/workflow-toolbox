import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'

export const importerFilename = (modulePath: string) => `${createHash('sha256').update(modulePath).digest('hex')}.mjs`

export async function importProbe(script: string, boundMs: number): Promise<{ hung: boolean }> {
  const child = spawn(process.execPath, [script], { stdio: ['pipe', 'pipe', 'pipe'] })
  return watchImport(child, boundMs)
}

interface ImportChild {
  on(event: string, listener: () => void): unknown
  kill(signal: 'SIGKILL'): unknown
}

export function watchImport(child: ImportChild, boundMs: number): Promise<{ hung: boolean }> {
  return new Promise((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill('SIGKILL')
      resolve({ hung: true })
    }, boundMs)
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ hung: false })
    }
    child.on('exit', finish)
    child.on('error', finish)
    // The open stdin pipe is intentional: ending it would conceal an entrypoint read on import.
  })
}
