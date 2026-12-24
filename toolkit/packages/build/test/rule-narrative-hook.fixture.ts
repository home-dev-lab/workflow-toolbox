import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import * as fs from 'node:fs'
import { writeFileSync } from 'node:fs'
// @ts-expect-error -- runtime .mjs helper intentionally has no declaration file.
import { runNarrativePlugin } from '../../../test-support/in-process-plugin.mjs'

export function runNarrativeHook(file: string, input: unknown, env: NodeJS.ProcessEnv, files = fs) {
  return runNarrativePlugin(file, { input: JSON.stringify(input), env, realFilesystem: true, fs: files,
    spawn: (_bin: string, argv: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) =>
      narrativeChild(env.TEST_RULE_STUB_MODE ?? 'valid', env.TEST_RULE_STUB_RECORD!, argv, options, files.writeFileSync) })
}

export function narrativeChild(mode: string, record: string, argv: string[], options: { cwd: string; env: NodeJS.ProcessEnv }, write = writeFileSync) {
  if (mode === 'absent') throw Object.assign(new Error('absent'), { code: 'ENOENT' })
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), unref() {},
  })
  child.stdin.end = ((input: string) => {
    const env = Object.fromEntries(['CLAUDE_CODE_DISABLE_THINKING', 'WT_RULE_NARRATIVE_SPLIT_CHILD',
      'ATRIUM_IDENTITY', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT'].filter(key => options.env[key] !== undefined)
      .map(key => [key, options.env[key]]))
    write(record, JSON.stringify({ argv, stdin: input, cwd: options.cwd, env }))
    child.stdout.emit('data', proposalOutput(mode, input))
    child.stdout.emit('end')
    child.emit('exit', mode === 'exit' ? 1 : 0)
    return child.stdin
  }) as typeof child.stdin.end
  return child
}

function proposalOutput(mode: string, input: string) {
  if (mode === 'invalid') return 'not JSON'
  if (mode === 'flood') return 'x'.repeat(70000)
  let proposals = JSON.parse(input).lines.map((line: { line: number }) => ({ line: line.line, text: 'Keep retries enabled.' }))
  if (mode === 'missing') proposals = []
  if (mode === 'dated') proposals[0].text = 'Keep retries since 2026-10-01.'
  if (mode === 'empty') proposals[0].text = ''
  const output = JSON.stringify({ proposals })
  return mode === 'fenced' ? '```json\n' + output + '\n```' : output
}
