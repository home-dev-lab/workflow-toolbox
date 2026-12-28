import { spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sealedPluginCliEnv } from './helpers/sealed-plugin-cli-env.js'

const HOOK = resolve(import.meta.dirname, '../../../../plugin/bin/wt-unquoted-tool-glob-guard-hook.mjs')
const present = (shell: string) => spawnSync(shell, ['-c', 'exit 0']).status === 0
const missing = process.platform === 'win32' ? ['POSIX shells'] : ['zsh', 'bash'].filter(shell => !present(shell))
const reason = missing.length ? ` (SKIPPED: this host has no ${missing.join(', no ')})` : ''
let root = ''
let work = ''

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'wt-glob-correction-'))
  work = join(root, 'work')
  mkdirSync(join(work, 'src'), { recursive: true })
  for (const name of ['a.mjs', 'b.ts', 'c.txt']) writeFileSync(join(work, 'src', name), 'foo\n')
})
afterAll(() => { rmSync(root, { recursive: true, force: true }) })

function shell(name: string, args: string[], command: string) {
  const { status, stdout, stderr } = spawnSync(name, [...args, '-c', command], { cwd: work, encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: root, LC_ALL: 'C' } })
  return { status, stdout, stderr }
}

function correct(command: string): string {
  const journal = join(root, 'journal')
  const result = spawnSync(process.execPath, [HOOK], { encoding: 'utf8',
    env: sealedPluginCliEnv(root, { WT_GUARD_JOURNAL_DIR: journal }),
    input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } }) })
  const output = JSON.parse(result.stdout).hookSpecificOutput
  expect(output).toHaveProperty('updatedInput')
  const rows = readdirSync(journal).flatMap(file => readFileSync(join(journal, file), 'utf8').trim().split('\n').map(line => JSON.parse(line)))
  expect(rows.at(-1)).toMatchObject({ guard: 'wt-unquoted-tool-glob-guard-hook.mjs', decision: 'corrected' })
  return output.updatedInput.command
}

// No file of the working directory itself matches, so bash passes the pattern through unexpanded:
// its result is what the author meant, and the one zsh must give after the correction.
describe.skipIf(missing.length > 0)(`a corrected command in a real zsh${reason}`, () => {
  it.each([
    'grep -rn foo src --include=*.mjs',
    'cd src/.. && grep -rn foo src --include=*.mjs',
    'grep -rn foo src --include=*.mjs --include=*.ts | sort',
    'grep -rl foo src --include=*.mjs | wc -l',
    'cd "$(pwd)" && find src -name *.ts',
    '(find . -path */src/a* -print); echo done',
  ])('gives in zsh what the original gives in bash: %j', command => {
    const wanted = shell('bash', ['--norc', '--noprofile'], command)
    expect(wanted).toMatchObject({ status: 0, stderr: '' })
    expect(wanted.stdout).not.toBe('')
    expect(shell('zsh', ['-f'], command).stderr).toContain('no matches found')
    expect(shell('zsh', ['-f'], correct(command))).toEqual(wanted)
  })
})

it.each([
  ["grep -rn foo src --include=*.ts && cat <<'EOF'\nit's --include=*.js\nEOF", false],
  ['find . -name *.md', true],
])('refuses a heredoc or an unwritable journal: %j', (command, unwritable) => {
  const journal = join(root, unwritable ? 'not-a-directory' : 'refused-journal')
  if (unwritable) writeFileSync(journal, 'fixture')
  const result = spawnSync(process.execPath, [HOOK], { encoding: 'utf8',
    env: sealedPluginCliEnv(root, { WT_GUARD_JOURNAL_DIR: journal }),
    input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } }) })
  expect(result.status).toBe(0)
  const output = JSON.parse(result.stdout).hookSpecificOutput
  expect(output.permissionDecision).toBe('deny')
  expect(output).not.toHaveProperty('updatedInput')
})
