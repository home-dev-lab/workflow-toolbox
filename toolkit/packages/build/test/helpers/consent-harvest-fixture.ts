import { readFileSync } from 'node:fs'
import path, { dirname, resolve } from 'node:path'
import { moduleSandbox } from './module-sandbox.js'
import { memoryFiles } from './memory-files.js'
import { expect } from 'vitest'

class FixtureDate extends Date {
  constructor(value: string | number = 1_797_120_000_000) { super(value) }
  static override now() { return 1_797_120_000_000 }
}

/** Full entries and their real helpers; only host operations are fixture-owned. */
function fixtureFiles() {
  const memory = memoryFiles(), { fs } = memory
  fs.mkdirSync('/fixture/tmp', { recursive: true })
  const manifest = resolve(import.meta.dirname, '../../../../../plugin/.claude-plugin/plugin.json')
  fs.mkdirSync(dirname(manifest), { recursive: true })
  fs.writeFileSync(manifest, '{"name":"workflow-toolbox","version":"0.1.0"}')
  return memory
}

export function consentHarvestFixture(paths = path) {
  const memory = fixtureFiles(), { fs } = memory
  function run(entry: string, args: string[] = [], env: Record<string, string | undefined> = {}, cwd = '/fixture', input = '') {
    let stdout = '', stderr = '', status = 0
    const exit = Object.assign(new Error('fixture exit'), { fixtureExit: true })
    const process = { argv: ['/fixture/node', entry, ...args], env, cwd: () => cwd,
      execPath: '/fixture/node', pid: 42, ppid: 1, platform: 'linux', getuid: () => 1000, exitCode: 0,
      stdout: { write: (text: string) => { stdout += text; return true } },
      stderr: { write: (text: string) => { stderr += text; return true } },
      exit: (code: number) => { status = code; throw exit } }
    const adapter = { ...fs, readFileSync: (file: string | number, encoding?: unknown) => file === 0 ? input : fs.readFileSync(file, encoding) }
    const runner = (command: string, argv: string[], options: unknown) => {
      expect(command).toBe('/fixture/node')
      expect(argv).toEqual([resolve(dirname(entry), '../skills/lesson-harvest/scripts/harvest-lessons.mjs'), argv[1], '--json'])
      expect(options).toEqual({ encoding: 'utf8', timeout: 10_000, maxBuffer: 8 * 1024 * 1024 })
      const result = run(argv[0]!, argv.slice(1), env, cwd)
      if (result.status) throw Object.assign(new Error(result.stderr), { status: result.status })
      return result.stdout
    }
    const sandbox = moduleSandbox({ 'node:fs': adapter, 'node:path': paths, 'node:os': { homedir: () => '/fixture/fallback-home' },
      'node:child_process': { execFileSync: runner },
      './lib/host/read-hook-payload.mjs': { readHookPayload: () => {
        let value = null
        try { value = JSON.parse(input || '{}') } catch { /* malformed input */ }
        return value
      } } }, { process, Date: FixtureDate, console: { log: (text: string) => { stdout += `${text}\n` } } },
    (file) => readFileSync(file, 'utf8').replace('await readHookPayload', 'readHookPayload')
      .replace(/catch\s*\((\w+)\)\s*\{/g, 'catch ($1) { if ($1?.fixtureExit) throw $1;'))
    fs.mkdirSync(dirname(entry), { recursive: true })
    if (!fs.existsSync(entry)) fs.writeFileSync(entry, '')
    try { sandbox.load(entry) } catch (error) { if (error !== exit) throw error }
    return { stdout, stderr, status: status || process.exitCode }
  }
  return { ...memory, run, tmpdir: () => '/fixture/tmp' }
}
