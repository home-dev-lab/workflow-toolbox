// In-process entry and runner contracts with a private toolkit fixture.
// Both the runner and the unconditional hook entry execute with explicit adapters.

import { memoryFiles } from './helpers/memory-files.js'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { moduleSandbox } from './helpers/module-sandbox.js'

import { beforeEach, describe, expect, it } from 'vitest'

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const HOOK = join(REPO_ROOT, 'plugin/bin/wt-label-intent-producer-hook.mjs')
const CORE = join(REPO_ROOT, 'plugin/bin/lib/label-intent-runner.mjs')
const process = { execPath: '/fixture/node', platform: 'linux', env: { PATH: '/fixture/bin' } }

let fs: ReturnType<typeof memoryFiles>['fs']
beforeEach(() => { fs = memoryFiles().fs })

function mkRoot(tag: string): string {
  const root = join('/fixture', tag)
  fs.mkdirSync(root, { recursive: true })
  return root
}

// The original assertion snippets execute in a fresh realm, without a child.

function runCoreSnippet(snippet: string): { stdout: string; stderr: string; status: number | null } {
  const loaded = moduleSandbox({ 'node:fs': fs }, { process }).load(CORE)
  const original = loaded.runLabelIntentLens as (input: Record<string, unknown>) => unknown
  const core = { ...loaded, runLabelIntentLens: (input: { toolkitDir: string; execFileImpl: (...args: unknown[]) => unknown }) =>
    original({ ...input, execFileImpl: (command: string, args: string[], options: unknown) => {
      expect(command).toBe(join(input.toolkitDir, 'node_modules/.bin/tsx'))
      expect(args).toEqual([join(input.toolkitDir, 'scripts/label-intent-lens.ts'), '--board', 'b1'])
      expect(options).toEqual({ timeout: 20000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
      return input.execFileImpl(command, args, options)
    } }) }
  const toolkit = makeFakeToolkit(mkRoot('core'), '')
  let stdout = ''
  runInNewContext(snippet.replaceAll(JSON.stringify(join(REPO_ROOT, 'toolkit')), JSON.stringify(toolkit)), {
    core, Error, console: { log: logLine(text => { stdout += text }) },
  })
  return { stdout, stderr: '', status: 0 }
}

function lensExecution(command: string, args: string[], options: { timeout: number; encoding: string; stdio: string[] }) {
  const script = args[0]!
  const toolkit = join(script, '../..')
  expect(command).toBe(join(toolkit, 'node_modules/.bin/tsx'))
  expect(args).toEqual([join(toolkit, 'scripts/label-intent-lens.ts'), '--board', 'b1'])
  expect(options).toEqual({ timeout: 20000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  const stop = new Error('fixture exit')
  let status = 0
  try {
    runInNewContext(fs.readFileSync(script, 'utf8'), {
      console: { log: logLine(text => { stdout += text }) },
      process: { exit: (code: number) => { status = code; throw stop } },
    })
  } catch (error) { if (error !== stop) throw error }
  if (status) throw Object.assign(new Error('Command failed'), { status, stdout })
  return stdout
}

function spawnSync(command: string, args: string[], options: { input: string; encoding: string; cwd?: string; env?: Record<string, string | undefined> }) {
  expect([command, args, options.encoding]).toEqual(['/fixture/node', [HOOK], 'utf8'])
  const output = { stdout: '', stderr: '', status: 0 }
  const fakeProcess = {
    ...process, env: options.env ?? {}, argv: [command, ...args],
    get exitCode() { return output.status }, set exitCode(value: number) { output.status = value },
    stdout: { write: (text: string) => { output.stdout += text } },
    stderr: { write: (text: string) => { output.stderr += text } },
  }
  const adapter = { ...fs, readFileSync: (file: string | number, encoding: string) =>
    file === 0 ? options.input : fs.readFileSync(String(file), encoding) }
  moduleSandbox({ 'node:fs': adapter, 'node:child_process': { execFileSync: lensExecution } }, { process: fakeProcess }).load(HOOK)
  return output
}

describe('label-intent-runner core', () => {
  it('parseLensOutput reads the real summary line the script prints', () => {
    const r = runCoreSnippet(
      `console.log(JSON.stringify(core.parseLensOutput('label-intent-lens — board 1\\n\\nTOTAL: 2 finding(s), 1 advisory/advisories, 40 card(s)\\nRESULT: FAIL (exit 1)\\n')))`,
    )
    expect(r.status).toBe(0)
    expect(JSON.parse(r.stdout)).toEqual({ findings: 2, advisories: 1, cards: 40 })
  })

  it('parseLensOutput returns null on unrecognized output — never a guessed zero', () => {
    const r = runCoreSnippet(`console.log(JSON.stringify(core.parseLensOutput('not the summary line at all')))`)
    expect(r.status).toBe(0)
    expect(r.stdout.trim()).toBe('null')
  })

  it('runLabelIntentLens: ran=false with no boardId — never calls execFile', () => {
    const r = runCoreSnippet(
      `let called = false; const result = core.runLabelIntentLens({ toolkitDir: '/nonexistent', boardId: undefined, execFileImpl: () => { called = true; return '' } }); console.log(JSON.stringify({ result, called }))`,
    )
    expect(r.status).toBe(0)
    const parsed = JSON.parse(r.stdout)
    expect(parsed.result.ran).toBe(false)
    expect(parsed.called).toBe(false)
  })

  it('runLabelIntentLens: a clean board (exit 0, 0 findings) reports ok:true', () => {
    const r = runCoreSnippet(
      `const result = core.runLabelIntentLens({ toolkitDir: ${JSON.stringify(join(REPO_ROOT, 'toolkit'))}, boardId: 'b1', execFileImpl: () => 'label-intent-lens — board b1\\n\\nTOTAL: 0 finding(s), 0 advisory/advisories, 5 card(s)\\nRESULT: PASS (exit 0)\\n' }); console.log(JSON.stringify(result))`,
    )
    expect(r.status).toBe(0)
    const result = JSON.parse(r.stdout)
    expect(result).toMatchObject({ ran: true, ok: true, findings: 0, advisories: 0, cards: 5 })
  })

  it('runLabelIntentLens: findings present (exit 1, execFile throws) still parses ok:false', () => {
    const r = runCoreSnippet(
      `const err = new Error('Command failed'); err.status = 1; err.stdout = 'label-intent-lens — board b1\\n\\nTOTAL: 3 finding(s), 0 advisory/advisories, 5 card(s)\\nRESULT: FAIL (exit 1)\\n'; const result = core.runLabelIntentLens({ toolkitDir: ${JSON.stringify(join(REPO_ROOT, 'toolkit'))}, boardId: 'b1', execFileImpl: () => { throw err } }); console.log(JSON.stringify(result))`,
    )
    expect(r.status).toBe(0)
    const result = JSON.parse(r.stdout)
    expect(result).toMatchObject({ ran: true, ok: false, findings: 3, advisories: 0, cards: 5 })
  })

  it('runLabelIntentLens: a genuine crash (throw, unparsable stdout) reports ran:false — never a guessed verdict', () => {
    const r = runCoreSnippet(
      `const err = new Error('ENOENT spawn tsx'); const result = core.runLabelIntentLens({ toolkitDir: ${JSON.stringify(join(REPO_ROOT, 'toolkit'))}, boardId: 'b1', execFileImpl: () => { throw err } }); console.log(JSON.stringify(result))`,
    )
    expect(r.status).toBe(0)
    const result = JSON.parse(r.stdout)
    expect(result.ran).toBe(false)
    expect(result.reason).toContain('ENOENT')
  })

  it('runLabelIntentLens: no vendored toolkit (tsx/script absent) reports ran:false, never calls execFile', () => {
    const missingToolkitDir = join(mkRoot('missing'), 'toolkit')
    const r = runCoreSnippet(
      `let called = false; const result = core.runLabelIntentLens({ toolkitDir: ${JSON.stringify(missingToolkitDir)}, boardId: 'b1', execFileImpl: () => { called = true; return '' } }); console.log(JSON.stringify({ result, called }))`,
    )
    expect(r.status).toBe(0)
    const parsed = JSON.parse(r.stdout)
    expect(parsed.result.ran).toBe(false)
    expect(parsed.called).toBe(false)
  })
})

// The hook's real entry resolves private toolkit files and calls a checked runner.

it('runLabelIntentLens: tsx present but lens script absent reports ran:false, never calls execFile', () => {
  const toolkitDir = join(mkRoot('missing-script'), 'toolkit')
  const tsxPath = join(toolkitDir, 'node_modules', '.bin', 'tsx')
  fs.mkdirSync(join(toolkitDir, 'node_modules', '.bin'), { recursive: true })
  fs.writeFileSync(tsxPath, '#!/usr/bin/env node\n', 'utf8')
  expect(fs.existsSync(tsxPath)).toBe(true)
  expect(fs.existsSync(join(toolkitDir, 'scripts', 'label-intent-lens.ts'))).toBe(false)
  const core = moduleSandbox({ 'node:fs': fs }, { process }).load(CORE)
  const run = core.runLabelIntentLens as (input: Record<string, unknown>) => unknown
  let called = false
  const result = run({ toolkitDir, boardId: 'b1', execFileImpl: () => {
    called = true
    return 'TOTAL: 0 finding(s), 0 advisory/advisories, 5 card(s)\n'
  } })
  expect(result).toEqual({ ran: false, reason: 'toolkit/scripts/label-intent-lens.ts not found — toolkit not vendored here' })
  expect(called).toBe(false)
})

function makeFakeToolkit(root: string, scriptBody: string): string {
  const toolkitDir = join(root, 'toolkit')
  fs.mkdirSync(join(toolkitDir, 'node_modules', '.bin'), { recursive: true })
  fs.mkdirSync(join(toolkitDir, 'node_modules', 'tsx', 'dist'), { recursive: true })
  fs.mkdirSync(join(toolkitDir, 'scripts'), { recursive: true })

  const scriptPath = join(toolkitDir, 'scripts', 'label-intent-lens.ts')
  fs.writeFileSync(scriptPath, scriptBody, 'utf8')

  // A fake tsx binary: a plain node script (registered as the "tsx" the hook
  // resolves) that just runs whatever .ts path it's given as plain JS —
  // fine here because the fixture "script" is deliberately plain JS syntax,
  // not real TypeScript.
  const tsxPath = join(toolkitDir, 'node_modules', '.bin', 'tsx')
  fs.writeFileSync(
    tsxPath,
    `#!/usr/bin/env node\nimport { pathToFileURL } from 'node:url';\nconst path = process.argv[2];\nconst rest = process.argv.slice(3);\nprocess.argv = [process.argv[0], path, ...rest];\nawait import(pathToFileURL(path).href);\n`,
    'utf8',
  )
  if (process.platform !== 'win32') fs.chmodSync(tsxPath, 0o755)
  fs.writeFileSync(join(toolkitDir, 'node_modules', 'tsx', 'dist', 'cli.mjs'), fs.readFileSync(tsxPath, 'utf8'), 'utf8')

  return toolkitDir
}

function runHook(payload: unknown, cwd: string): { stdout: string; stderr: string; status: number | null } {
  const res = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, PATH: process.env.PATH },
    cwd,
  })
  return { stdout: (res.stdout ?? '').trim(), stderr: (res.stderr ?? '').trim(), status: res.status }
}

const FAKE_LENS_CLEAN = `
console.log('label-intent-lens — board b1');
console.log('');
console.log('TOTAL: 0 finding(s), 0 advisory/advisories, 3 card(s)');
console.log('RESULT: PASS (exit 0)');
process.exit(0);
`

const FAKE_LENS_FINDINGS = `
console.log('label-intent-lens — board b1');
console.log('');
console.log('card c1');
console.log('  [priority] card body names P1 in prose but the label is missing');
console.log('    > P1 chore, effort:M');
console.log('');
console.log('TOTAL: 1 finding(s), 0 advisory/advisories, 3 card(s)');
console.log('RESULT: FAIL (exit 1)');
process.exit(1);
`

describe('wt-label-intent-producer-hook (integration — real execFileSync against a fake toolkit)', () => {
  it('silent on a non-get_board tool call', () => {
    const root = mkRoot('other-tool')
    const r = runHook({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: {}, cwd: root }, root)
    expect(r.status).toBe(0)
    expect(r.stdout).toBe('')
  })

  it('silent when no toolkit is vendored at cwd/toolkit', () => {
    const root = mkRoot('no-toolkit')
    const r = runHook(
      { hook_event_name: 'PostToolUse', tool_name: 'mcp__planka__get_board', tool_input: { boardId: 'b1' }, cwd: root },
      root,
    )
    expect(r.status).toBe(0)
    expect(r.stdout).toBe('')
  })

  it('silent when the lens actually ran and the board is clean — no false noise', () => {
    const root = mkRoot('clean')
    makeFakeToolkit(root, FAKE_LENS_CLEAN)
    const r = runHook(
      { hook_event_name: 'PostToolUse', tool_name: 'mcp__planka__get_board', tool_input: { boardId: 'b1' }, cwd: root },
      root,
    )
    expect(r.status).toBe(0)
    expect(r.stdout).toBe('')
  })

  it('RED, fixture on purpose: a real label mismatch produces a real additionalContext notice, never silence', () => {
    const root = mkRoot('findings')
    makeFakeToolkit(root, FAKE_LENS_FINDINGS)
    const r = runHook(
      { hook_event_name: 'PostToolUse', tool_name: 'mcp__planka__get_board', tool_input: { boardId: 'b1' }, cwd: root },
      root,
    )
    expect(r.status).toBe(0)
    expect(r.stdout).not.toBe('')
    const payload = JSON.parse(r.stdout)
    expect(payload.hookSpecificOutput.hookEventName).toBe('PostToolUse')
    expect(payload.hookSpecificOutput.additionalContext).toContain('1 finding(s)')
    expect(payload.hookSpecificOutput.additionalContext).toContain('b1')
    // Requirement 3: reports, never acts — the notice must never instruct an
    // edit, only a report + the read-only command to see detail.
    expect(payload.hookSpecificOutput.additionalContext.toLowerCase()).toContain('do not change any label')
  })

  it('degrades to silence, not a crash, when tool_input.boardId is missing', () => {
    const root = mkRoot('no-board-id')
    makeFakeToolkit(root, FAKE_LENS_FINDINGS)
    const r = runHook(
      { hook_event_name: 'PostToolUse', tool_name: 'mcp__planka__get_board', tool_input: {}, cwd: root },
      root,
    )
    expect(r.status).toBe(0)
    expect(r.stdout).toBe('')
  })

  it('degrades to silence, not a crash, on malformed stdin', () => {
    const root = mkRoot('malformed-stdin')
    const res = spawnSync(process.execPath, [HOOK], { input: '{not json', encoding: 'utf8', cwd: root })
    expect(res.status).toBe(0)
  })
})

describe('label-intent entry guard alternatives', () => {
  it.each([
    { agent_id: 'delegate' },
    { hook_event_name: 'PreToolUse' },
    { tool_name: 'Bash' },
    { tool_input: { boardId: '' } },
    { tool_input: { boardId: 42 } },
    { cwd: '' },
    { cwd: undefined },
  ])('does not execute the lens for an ineligible payload %j', (override) => {
    const root = mkRoot('guard')
    makeFakeToolkit(root, FAKE_LENS_FINDINGS)
    const result = runHook({ hook_event_name: 'PostToolUse', tool_name: 'mcp__planka__get_board', tool_input: { boardId: 'b1' }, cwd: root, ...override }, root)
    expect(result).toEqual({ status: 0, stdout: '', stderr: '' })
  })
  it.each([undefined, ''])('accepts an omitted or empty optional event and agent (%s)', (value) => {
    const root = mkRoot('optional')
    makeFakeToolkit(root, FAKE_LENS_FINDINGS)
    const result = runHook({ hook_event_name: value, agent_id: value, tool_name: 'mcp__planka__get_board', tool_input: { boardId: 'b1' }, cwd: root }, root)
    expect(result.status).toBe(0)
    expect(JSON.parse(result.stdout).hookSpecificOutput.hookEventName).toBe('PostToolUse')
  })
})
import { logLine } from '../../../test-support/captured-output.mjs'
