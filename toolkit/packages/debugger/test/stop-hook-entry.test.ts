import { afterEach, describe, expect, it } from 'vitest'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { privateModule } from '../../../test-support/private-module.mjs'

// The entry still runs at import; its entire process object belongs to this case.
const process = { env: {} as NodeJS.ProcessEnv }
const systemTmp = tmpdir()
const HERE = dirname(fileURLToPath(import.meta.url))
const COMPLETED = join(HERE, 'fixtures', 'real-completed.json')
const made: string[] = []

afterEach(() => {
  process.env = {}
  for (const path of made.splice(0)) rmSync(path, { recursive: true, force: true })
})

// Case setup, applied inside the case's private root: an extra env value, or a completed
// workflow journal copied from the committed fixture into that session's workflows directory.
// The project directory name is a literal slug, never computed by the code under test.
type Setup = { env?: Record<string, string>; journal?: { slug: string; sessionId: string } }

async function runHook(input: string, setup: Setup = {}): Promise<{ stdout: string; stderr: string }> {
  const root = mkdtempSync(join(systemTmp, 'wt-stop-entry-'))
  made.push(root)
  process.env['TMPDIR'] = root
  process.env['CLAUDE_CONFIG_DIR'] = join(root, '.claude')
  delete process.env['DWT_WORKFLOW_LOG_DIR']
  Object.assign(process.env, setup.env)
  if (setup.journal) {
    const dir = join(root, '.claude', 'projects', setup.journal.slug, setup.journal.sessionId, 'workflows')
    mkdirSync(dir, { recursive: true })
    copyFileSync(COMPLETED, join(dir, 'wf_characterized.json'))
  }

  const output = { stdout: '', stderr: '' }
  let exited!: () => void
  const done = new Promise<void>((resolve) => { exited = resolve })
  const stdin = {
    pause: () => {}, destroy: () => {}, removeListener: () => {},
    once: (event: string, listener: () => void) => { if (event === 'end') listener(); return stdin },
    setEncoding: (encoding: string) => { expect(encoding).toBe('utf8'); return stdin },
    on: (event: string, listener: (value?: string) => void) => {
      if (event === 'data') listener(input)
      if (event === 'end') listener()
      return stdin
    },
  }
  privateModule(new URL('../src/stop-hook.ts', import.meta.url), root, {
    env: process.env, cwd: () => root, stdin,
    stdout: { write: (text: string) => { output.stdout += text; return true } },
    stderr: { write: (text: string) => { output.stderr += text; return true } },
    exit: (code: number) => { expect(code).toBe(0); exited() },
    set exitCode(code: number) { expect(code).toBe(0); exited() },
  })
  await done
  if (output.stdout === '{}' && input.includes('session-characterization')) {
    expect(JSON.parse(readFileSync(join(root, 'wt-stop-hook', 'session-characterization.json'), 'utf8')))
      .toEqual({ pending: [], reported: [], tries: {} })
  }
  return output
}

describe('Stop-hook source entry', () => {
  it('fails open for malformed input', async () => {
    expect((await runHook('{')).stdout).toBe('{}')
  })

  it('emits nothing stateful when the payload has no session id', async () => {
    expect((await runHook(JSON.stringify({ cwd: '/tmp/no-session' }))).stdout).toBe('{}')
  })

  it('fails open when the entry self-test forces an asynchronous rejection', async () => {
    const result = await runHook('{}', { env: { WT_FAIL_OPEN_TRACE_SELF_TEST: 'wt-stop-hook.mjs' } })
    expect(result.stdout).toBe('{}')
    expect(result.stderr).toContain('FAILED OPEN - forced fail-open self-test')
    delete process.env['WT_FAIL_OPEN_TRACE_SELF_TEST']
  })

  it('writes empty state and emits an empty surface when no workflows are present', async () => {
    const result = await runHook(JSON.stringify({
      session_id: 'session-characterization',
      cwd: '/tmp/stop-hook-characterization',
      stop_hook_active: false,
      background_tasks: [],
    }))
    expect(result.stdout).toBe('{}')
    expect(result.stderr).toBe('')
  })

  it('resolves a completed workflow journal and emits its full audit surface', async () => {
    const cwd = '/tmp/stop-hook-full-characterization'
    const sessionId = 'session-full-characterization'
    const result = await runHook(JSON.stringify({
      session_id: sessionId,
      cwd,
      stop_hook_active: false,
      background_tasks: [{ id: 'wsmktx6hv', type: 'workflow', status: 'completed', name: 'characterized' }],
    }), { journal: { slug: '-tmp-stop-hook-full-characterization', sessionId } })
    expect(result.stdout).toContain('wf_characterized')
    expect(result.stderr).toBe('')
  })
})
