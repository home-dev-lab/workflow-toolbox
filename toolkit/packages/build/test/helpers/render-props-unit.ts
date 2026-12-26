import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { join, dirname } from 'node:path'
import { runInNewContext } from 'node:vm'
import { expect } from 'vitest'

export async function renderPropsSelftest(file: string, filter: string, env: Record<string, string>) {
  const source = fs.readFileSync(file, 'utf8')
  const hookDir = dirname(file)
  const functions = source.slice(source.indexOf('function declaredKeys('), source.indexOf('const root = mkdtempSync('))
  const cases = source.slice(source.indexOf("await test('[blank pane fix schema lock]"), source.indexOf("await test('stale liveness metadata"))
  const result = { status: 0, stdout: '', stderr: '', probes: [] as unknown[][] }
  const spawnSync = (command: string, args: string[], options: { encoding: string; timeout: number; killSignal: string; env: Record<string, string> }) => {
    expect(command).toBe('claude'); expect(args).toEqual(['--version'])
    expect(options).toMatchObject({ encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL' })
    expect(options.env.CLAUDE_CONFIG_DIR).toMatch(/wir-claude-version-/)
    expect(fs.statSync(options.env.CLAUDE_CONFIG_DIR!).isDirectory()).toBe(true)
    result.probes.push([command, args, options])
    return { status: null, stdout: '', error: { code: 'ETIMEDOUT' } }
  }
  const globals = { assert, ...fs, join, hookDir, spawnSync, structuredClone,
    tmpdir: () => env.HOME!, homedir: () => env.HOME!, process: { env },
    pinSource: fs.readFileSync(join(hookDir, 'render-props.snapshot.json'), 'utf8'),
    renderPropsDeclarations: join(hookDir, 'render-props.host.d.ts'),
    console: { log: (text: string) => { result.stdout += `${text}\n` } },
  }
  result.status = await runInNewContext(`(async () => {
    const renderPropsPin = JSON.parse(pinSource);
    const renderPropsSnapshot = renderPropsPin.components;
    ${functions}
    let count = 0, failed = 0;
    async function test(name, fn) {
      if (!name.includes(${JSON.stringify(filter)})) return;
      count++;
      try { await fn(); console.log('PASS ' + name); }
      catch (error) { failed++; console.log('FAIL ' + name + ': ' + error.message); }
    }
    ${cases}
    console.log('tests: ' + (count - failed) + '/' + count);
    return failed ? 1 : 0;
  })()`, globals)
  return result
}
