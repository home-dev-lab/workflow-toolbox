import * as fs from 'node:fs'
import { Script } from 'node:vm'
import { join } from 'node:path'
import { deepStrictEqual } from 'node:assert'
import { fixtureGit } from './gate-repository-fixture.js'

export type Result = { stdout: string; stderr: string; status: number | null; signal: string | null; error?: Error }
export function gitResult(args: string[], cwd: string, env: NodeJS.ProcessEnv = {}): Result {
  if (env.PATH?.endsWith('no-such-bin')) return { stdout: '', stderr: '', status: null, signal: null, error: new Error('ENOENT') }
  try { return { stdout: fixtureGit(cwd, args), stderr: '', status: 0, signal: null } }
  catch (error) { return { stdout: '', stderr: String(error), status: 128, signal: null } }
}
export function executeProcess(program: string, args: string[], cwd: string): Result {
  if (program === '/no/such/binary-xyz') return { stdout: '', stderr: '', status: null, signal: null, error: new Error('ENOENT') }
  deepStrictEqual(program, process.execPath)
  deepStrictEqual(args[0], '-e')
  let stdout = '', stderr = '', status: number | null = 0, signal: string | null = null
  const stopped = new Error('fixture process stopped')
  const processDouble = { pid: 100, argv: ['/node', ...args.slice(2)],
    exit: (code: number) => { status = code; throw stopped },
    kill: (_pid: number, name: string) => { status = null; signal = name; throw stopped },
  }
  const files = { ...fs, writeFileSync: (file: string, body: string) => fs.writeFileSync(join(cwd, file), body) }
  const require = (name: string) => {
    if (['fs', 'node:fs'].includes(name)) return files
    if (['child_process', 'node:child_process'].includes(name)) return { execFileSync: (cmd: string, argv: string[]) => { deepStrictEqual(cmd, 'git'); return fixtureGit(cwd, argv) } }
    throw new Error(`Unscripted child import: ${name}`)
  }
  try {
    new Script(`(function(process,require,console){${args[1]}\n})`).runInThisContext()(processDouble, require, {
      log: (text: string) => { stdout += text + '\n' }, error: (text: string) => { stderr += text + '\n' },
    })
  } catch (error) { if (error !== stopped) throw error }
  return { stdout, stderr, status, signal }
}
