import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { expect, vi } from 'vitest'
import { isolatedModule } from './isolated-module.js'
import { moduleSandbox } from './module-sandbox.js'

const HOOK = fileURLToPath(new URL('../../../../../plugin/bin/wt-rule-convention-guard-hook.mjs', import.meta.url))
type ChildOptions = { cwd: string; env: NodeJS.ProcessEnv }

export function aliveOnProc(stat: string, read = (file: string) => fs.readFileSync(file, 'utf8')): boolean {
  try { return !read(stat).includes(') Z ') }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ESRCH') return false
    throw error
  }
}

function proposal(mode: string, stdin: string) {
  if (mode === 'invalid') return 'not JSON'
  if (mode === 'flood') return 'x'.repeat(70000)
  const request = JSON.parse(stdin) as { lines: { line: number }[] }
  const text = mode === 'dated' ? 'Keep retries since 2026-10-01.' : mode === 'empty' ? '' : 'Keep retries enabled.'
  const proposals = mode === 'missing' ? [] : request.lines.map(({ line }) => ({ line, text }))
  const json = JSON.stringify({ proposals })
  return mode === 'fenced' ? `\x60\x60\x60json\n${json}\n\x60\x60\x60` : json
}

function fakeChild(_bin: string, argv: string[], options: ChildOptions) {
  const mode = options.env.TEST_RULE_STUB_MODE ?? 'valid'
  if (mode === 'absent') throw Object.assign(new Error('missing fixture'), { code: 'ENOENT' })
  const stdout = Object.assign(new EventEmitter(), { setEncoding: vi.fn(), destroy: vi.fn() })
  const child = Object.assign(new EventEmitter(), { stdout, unref: vi.fn(), kill: vi.fn(),
    stdin: Object.assign(new EventEmitter(), { destroy: vi.fn(), end: (stdin: string): void => {
      const env = Object.fromEntries(['ATRIUM_IDENTITY', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT',
        'CLAUDE_CODE_DISABLE_THINKING', 'WT_RULE_NARRATIVE_SPLIT_CHILD']
        .filter(key => options.env[key] !== undefined).map(key => [key, options.env[key]]))
      fs.writeFileSync(options.env.TEST_RULE_STUB_RECORD!, JSON.stringify({ argv, stdin, cwd: options.cwd, env }))
      stdout.emit('data', proposal(mode, stdin))
      stdout.emit('end')
      child.emit('exit', mode === 'exit' ? 1 : 0, null)
    } }),
  })
  return child
}

export async function runNarrativeHook(payload: unknown, env: NodeJS.ProcessEnv) {
  let stdout = '', stderr = ''
  const root = path.dirname(env.TEST_RULE_STUB_RECORD!)
  fs.mkdirSync(path.join(root, 'plugins', 'store'), { recursive: true })
  fs.writeFileSync(path.join(root, 'plugins', 'store', 'wt-secret-guard.json'),
    JSON.stringify({ salt: 'synthetic-fixture', detections: { entries: [] } }))
  const host = { env, argv: ['node', HOOK], platform: 'linux', pid: 42, cwd: () => root,
    stderr: { write: (text: string) => { stderr += text } } }
  const adapter = { ...fs, writeSync: (fd: number, text: string) => {
    if (fd === 2) stderr += text
    else stdout += text
    return Buffer.byteLength(text)
  } }
  const sandbox = moduleSandbox({ 'node:fs': adapter,
    'node:os': { homedir: () => root, tmpdir: () => root },
    'node:child_process': { spawn: fakeChild },
  }, { process: host, Date, setTimeout, clearTimeout })
  const load = (file: string) => sandbox.load(path.join(path.dirname(HOOK), 'lib', file))
  const input = { readFileSync: () => JSON.stringify(payload) }
  const os = { homedir: () => root }
  await isolatedModule(pathToFileURL(HOOK), {
    'node:fs': { ...input, default: input }, 'node:os': { ...os, default: os }, 'node:path': { ...path, default: path },
    './lib/fail-open-trace.mjs': load('fail-open-trace.mjs'), './lib/guard-journal.mjs': load('guard-journal.mjs'),
    './lib/host/entry-guard.mjs': load('host/entry-guard.mjs'),
    './lib/host/rule-narrative-process.mjs': load('host/rule-narrative-process.mjs'),
    './lib/rule-narrative-detect.mjs': load('rule-narrative-detect.mjs'),
    './lib/rule-narrative-split.mjs': load('rule-narrative-split.mjs'),
  }, { process: host, AbortController, setTimeout, clearTimeout })
  expect(stderr).toBe('')
  const output = stdout ? JSON.parse(stdout).hookSpecificOutput : {}
  if (stdout) expect(output.hookEventName).toBe('PreToolUse')
  return { status: 0, stdout, decision: output.permissionDecision, reason: output.permissionDecisionReason ?? '' }
}
