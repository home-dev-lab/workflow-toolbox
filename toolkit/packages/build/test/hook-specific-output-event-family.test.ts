import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, expect, it } from 'vitest'
import { scanPlugin, scanSource, type Justifications } from './helpers/hook-output-scan.js'
import { scanManifest } from './helpers/hook-output-manifest.js'
import { eventRole, isAdoptInstaller, isSkillManifest, proofUrl, serializedHook } from './helpers/tc-cp-1-runtime.js'
import { pathModels } from './helpers/windows-path-model.js'

const PLUGIN = fileURLToPath(new URL('../../../../plugin', import.meta.url))
const SCAN_ROOT = process.env.WT_HOOK_OUTPUT_ROOT ?? PLUGIN
const roots: string[] = []
function scratch() {
  const root = mkdtempSync(join(tmpdir(), 'wt-hook-output-'))
  roots.push(root)
  return root
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function runScript(root: string, script: string, input?: unknown) {
  void root
  return serializedHook(script, input)
}

function moduleUrl(file: string) { return JSON.stringify(pathToFileURL(join(PLUGIN, file)).href) }

function proveJournalProjection() {
  const root = scratch()
  const parsed = runScript(root, `import { emitGuardNotice } from ${moduleUrl('bin/lib/guard-journal.mjs')};
    emitGuardNotice({payload: {agent_id: 'child', hook_event_name: 'PostToolUse'}, stdoutJson: {
      hookSpecificOutput: {hookEventName: 'PreToolUse', additionalContext: 'fixture', permissionDecision: 'deny'}
    }});`)
  expect(parsed).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: 'fixture' } })
  // The systemMessage route has no envelope event: the registered input event is the one serialized.
  const fallback = runScript(root, `import { emitGuardNotice } from ${moduleUrl('bin/lib/guard-journal.mjs')};
    emitGuardNotice({payload: {agent_id: 'child', hook_event_name: 'PostToolUse'}, stdoutJson: {systemMessage: 'fixture'}});`)
  expect(fallback).toEqual({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'fixture' } })
}

function proveAdoptEvents() {
  const root = scratch()
  for (const event of ['SessionStart', 'PostToolUse']) {
    const parsed = runScript(root, `import { main } from ${moduleUrl('bin/wt-adopt-check-hook.mjs')}; main();`, {
      hook_event_name: event, source: 'startup', tool_name: 'Bash', cwd: root, tool_input: { command: 'git push public HEAD:main' },
    })
    expect(parsed.hookSpecificOutput.hookEventName).toBe(event)
    expect(parsed.hookSpecificOutput.additionalContext).toEqual(expect.any(String))
  }
}

async function proveSdkFallback() {
  const callback = eventRole().hooks.PreToolUse[0]!.hooks[0]!
  for (const input of [{ hook_event_name: 'PreToolUse' }, {}]) {
    const parsed = JSON.parse(JSON.stringify(await callback(input)))
    expect(parsed.hookSpecificOutput).toMatchObject({ hookEventName: 'PreToolUse', permissionDecision: 'deny' })
  }
}

const JUSTIFIED: Justifications = new Map([
  ['bin/lib/guard-journal.mjs:subagentEvent', {
    reason: 'Subagent projection copies the caller envelope event, else the registered input event, and emits nothing without a string event; both serialized routes are exercised here.', prove: proveJournalProjection,
  }],
  ['bin/wt-adopt-check-hook.mjs:event', {
    reason: 'resolveEvent selects SessionStart or PostToolUse; both real hook output routes are parsed here.', prove: proveAdoptEvents,
  }],
  ["bin/lib/sdk-role-profile.mjs:input?.hook_event_name ?? 'PreToolUse'", {
    reason: 'SDK fallback echoes the registered input event, defaulting to PreToolUse; callback results are serialized here.', prove: proveSdkFallback,
  }],
])

// Cold Linux scan (10 runs): median 4798.203 ms, max 9698.302 ms, above the
// 2000 ms target. Windows CI exceeded 20 s; allow 60 s (3x that budget) for
// this cold family scan. Subsequent scans reuse content-validated analysis.
it('every plugin hookSpecificOutput emission carries its registered hookEventName', () => {
  const result = scanPlugin(SCAN_ROOT, JUSTIFIED)
  expect(result.emissions).toBeGreaterThan(40)
  expect(result.problems, result.problems.join('\n')).toEqual([])
  expect([...result.justified].sort()).toEqual([...JUSTIFIED.keys()].sort())
}, 60_000)

it.each([...JUSTIFIED])('serialized dynamic event contract: %s', async (_key, entry) => { await entry.prove() })

// The proofs run on every OS runner: the proof module must be a file of that host, and the role fixture must
// recognise a skill manifest in that host's spelling (Windows CI: "File URL path must be absolute", ENOENT on SKILL.md).
it.each(pathModels)('the serialized proof module is an absolute file on $name', (model) => {
  expect(() => model.fileURLToPath(proofUrl(model))).not.toThrow()
})
it.each(pathModels)('the SDK role fixture recognises a skill manifest spelled for $name', (model) => {
  const skills = model.path.join(model.path.resolve('/checkout'), 'plugin', 'skills', 'changelog')
  expect(isSkillManifest(model.path.join(skills, 'SKILL.md'))).toBe(true)
  expect(isSkillManifest(model.path.join(skills, 'NOT-SKILL.md'))).toBe(false)
})
// The adopt-check hook spawns the installer by its checkout path; Windows CI: the fake spawn refused a backslash
// path, the hook failed open with no output, and the proof read "Unexpected end of JSON input".
it.each(pathModels)('the adopt-check spawn fixture recognises the installer spelled for $name', (model) => {
  const scripts = model.path.join(model.path.resolve('/checkout'), 'plugin', 'skills', 'adopt', 'scripts')
  expect(isAdoptInstaller(model.path.join(scripts, 'install.mjs'))).toBe(true)
  expect(isAdoptInstaller(model.path.join(scripts, 'uninstall.mjs'))).toBe(false)
})

const RULE_DECISIONS: Array<Record<string, unknown> | undefined> = [undefined, {}, { hookEventName: undefined }, { hookEventName: 'PostToolUse', permissionDecision: 'deny' }]
it.each(RULE_DECISIONS)(
  'rule decision writer owns the event regardless of caller input: %j', (decision) => {
    const parsed = runScript(scratch(), `import { writeRuleDecision } from ${moduleUrl('bin/lib/host/rule-narrative-process.mjs')};
      writeRuleDecision(${decision === undefined ? 'undefined' : JSON.stringify(decision)});`)
    expect(parsed.hookSpecificOutput?.hookEventName).toBe('PreToolUse')
    if (decision?.permissionDecision) expect(parsed.hookSpecificOutput.permissionDecision).toBe('deny')
  },
)

const invalidSources = [
  ['deleted event', 'function f(){const x = {hookEventName: "PreToolUse"}; delete x.hookEventName; write({hookSpecificOutput: x})}'],
  ['deleted aliased event', 'function f(){const x = {hookEventName: "PreToolUse"}; const alias = x; delete alias.hookEventName; write({hookSpecificOutput: x})}'],
  ['wrong direct event assignment', 'function f(){const x = {hookEventName: "PreToolUse"}; x.hookEventName = "Stop"; write({hookSpecificOutput: x})}'],
  ['wrong aliased event assignment', 'function f(){const x = {hookEventName: "PreToolUse"}; const alias = x; alias.hookEventName = "Stop"; write({hookSpecificOutput: x})}'],
  ['wrong nested event assignment', 'function f(){const envelope = {hookSpecificOutput: {hookEventName: "PreToolUse"}}; envelope.hookSpecificOutput.hookEventName = "Stop"; write(envelope)}'],
  ['dynamic aliased event assignment', 'function f(){const x = {hookEventName: "PreToolUse"}; const alias = x; alias.hookEventName = event; write({hookSpecificOutput: x})}'],
  ['short-circuit and assignment', 'function f(){const x = {}; warn && (x.hookEventName = "PreToolUse"); write({hookSpecificOutput: x})}'],
  ['short-circuit or assignment', 'function f(){const x = {}; warn || (x.hookEventName = "PreToolUse"); write({hookSpecificOutput: x})}'],
  ['short-circuit nullish assignment', 'function f(){const x = {}; warn ?? (x.hookEventName = "PreToolUse"); write({hookSpecificOutput: x})}'],
  ['conditional expression assignment', 'function f(){const x = {}; warn ? (x.hookEventName = "PreToolUse") : null; write({hookSpecificOutput: x})}'],
  ['envelope serializer', 'write({hookSpecificOutput: {hookEventName: "PreToolUse"}, toJSON(){return {}}})'],
  ['output serializer', 'write({hookSpecificOutput: {hookEventName: "PreToolUse", toJSON(){return {}}}})'],
  ['computed envelope key', 'write({["hookSpecificOutput"]: {hookEventName: "PreToolUse"}})'],
  ['computed concatenated envelope key', 'process.stdout.write(JSON.stringify({["hook" + "SpecificOutput"]: {}}))'],
  ['computed notice key', 'emitGuardNotice({stdoutJson: {["hookSpecificOutput"]: {hookEventName: "PreToolUse"}}})'],
  ['computed aliased envelope key', 'const envelope = {["hookSpecificOutput"]: {hookEventName: "PreToolUse"}}; write(envelope)'],
  ['missing field', 'write({hookSpecificOutput: {permissionDecision: "deny"}})'],
  ['escaped identifier', 'write({hook\\u0053pecificOutput: {}})'],
  ['escaped string key', 'write({"hook\\u0053pecificOutput": {}})'],
  ['hex escaped string key', 'write({"\\x68ookSpecificOutput": {}})'],
  ['octal escaped string key', 'write({"\\150ookSpecificOutput": {}})'],
  ['code point escaped string key', 'write({"\\u{68}ookSpecificOutput": {}})'],
  ['non-escape string key', 'write({"hookSpecifi\\cOutput": {}})'],
  ['continued string key', 'write({"hookSpeci' + '\\' + '\n' + 'ficOutput": {}})'],
  ['unresolved shorthand', 'write({hookSpecificOutput})'],
  ['conditional bad branch', 'write({hookSpecificOutput: warn ? {hookEventName: "PreToolUse"} : {}})'],
  ['bad local initializer', 'function f() {const output = {}; write({hookSpecificOutput: output})}'],
  ['bad local reassignment', 'function f() {let output = {hookEventName: "PreToolUse"}; output = {}; write({hookSpecificOutput: output})}'],
  ['conditional event assignment', 'function f() {const output = {}; if (warn) output.hookEventName = "PreToolUse"; write({hookSpecificOutput: output})}'],
  ['spread overrides event', 'write({hookSpecificOutput: {hookEventName: "PreToolUse", ...unknown}})'],
  ['spread assigns undefined', 'write({hookSpecificOutput: {hookEventName: "PreToolUse", ...{hookEventName: undefined}}})'],
  ['element assignment', 'out["hookSpecificOutput"] = unresolved'],
  ['resolved element key', 'function f(){const key = "hookSpecificOutput"; out[key] = unresolved}'],
  ['member assignment', 'out.hookSpecificOutput = {}'],
  ['JSON missing field', 'write(\'{"hookSpecificOutput":{}}\')'],
  ['JSON sibling field', 'write(\'{"hookSpecificOutput":{},"hookEventName":"PreToolUse"}\')'],
  ['JSON second bad envelope', 'write(\'[{"hookSpecificOutput":{"hookEventName":"PreToolUse"}},{"hookSpecificOutput":{}}]\')'],
  ['wrong registration', 'write({hookSpecificOutput: {hookEventName: "Stop"}})'],
  ['non-literal event', 'write({hookSpecificOutput: {hookEventName: event}})'],
]
it.each(invalidSources)('scanner rejects %s', (_name, source) => {
  expect(scanSource('fixture.mjs', source!, new Set(['PreToolUse'])).problems.length).toBeGreaterThan(0)
})

it.each([
  'write({hookSpecificOutput: warn ? {hookEventName: "PreToolUse"} : {hookEventName: "PreToolUse"}})',
  'function f(){const output = {hookEventName: "PreToolUse"}; output.additionalContext = "context"; write({hookSpecificOutput: output})}',
  'function f(){const output = warn ? {additionalContext: "context"} : {permissionDecision: "deny"}; write({hookSpecificOutput: {hookEventName: "PreToolUse", ...output}})}',
  'write({hookSpecificOutput: {...unknown, hookEventName: "PreToolUse"}})',
  'write({"hook\\u0053pecificOutput": {hookEventName: "PreToolUse"}})',
  'function f(){const hookSpecificOutput = {hookEventName: "PreToolUse"}; write({hookSpecificOutput})}',
  'out["hookSpecificOutput"] = {hookEventName: "PreToolUse"}',
  'function f(){const output = {}; output.hookEventName = "PreToolUse"; write({hookSpecificOutput: output})}',
  'function f(){const output = {hookEventName: "PreToolUse"}; const alias = output; alias.hookEventName = "PreToolUse"; write({hookSpecificOutput: output})}',
])('scanner accepts supported construction %s', (source) => {
  expect(scanSource('fixture.mjs', source, new Set(['PreToolUse'])).problems).toEqual([])
})

it('computed serialized keys need an exercised justification', async () => {
  const property = '["hook" + "SpecificOutput"]: {hookEventName: "PreToolUse"}'
  const source = `write({${property}})`
  const key = `fixture.mjs:${property}`
  const entry = { reason: 'The computed fixture key serializes the registered event.', prove: () => {
    const output = runScript(scratch(), `process.stdout.write(JSON.stringify({${property}}))`)
    expect(output.hookSpecificOutput.hookEventName).toBe('PreToolUse')
  } }
  const result = scanSource('fixture.mjs', source, new Set(['PreToolUse']), new Map([[key, entry]]))
  expect(result.problems).toEqual([])
  expect([...result.justified]).toEqual([key])
  await entry.prove()
})

function pluginCopy() {
  const root = scratch()
  cpSync(join(PLUGIN, 'bin'), join(root, 'bin'), { recursive: true })
  cpSync(join(PLUGIN, '.claude-plugin'), join(root, '.claude-plugin'), { recursive: true })
  return root
}

// One whole-plugin scan: the clean plugin is already proven by the test above, and the copy is disposable.
it('family lock catches one removed event on a disposable plugin copy', () => {
  const root = pluginCopy()
  const file = join(root, 'bin/wt-version-guard-hook.mjs')
  const original = readFileSync(file, 'utf8')
  const mutated = original.replace("hookEventName: 'PreToolUse', ", '')
  expect(mutated, 'the fixture edit must remove one event').not.toBe(original)
  writeFileSync(file, mutated)
  const result = scanPlugin(root, JUSTIFIED)
  expect(result.problems).toEqual([expect.stringMatching(/bin\/wt-version-guard-hook\.mjs:\d+: hookSpecificOutput requires a provable hookEventName/)])
})

it('registration coverage refuses a new unsupported hook executable', () => {
  const root = pluginCopy()
  const manifest = join(root, '.claude-plugin/plugin.json')
  const value = JSON.parse(readFileSync(manifest, 'utf8'))
  value.hooks.PreToolUse.push({ hooks: [{ command: 'python "${CLAUDE_PLUGIN_ROOT}/bin/new-hook.py"' }] })
  writeFileSync(manifest, JSON.stringify(value))
  expect(scanPlugin(root, JUSTIFIED).problems).toContain('bin/new-hook.py: registered hook executable type is unsupported')
})

it.each([
  `node -e 'process.stdout.write("{}")'`,
  'node bin/new-hook.mjs',
  'node "${CLAUDE_PLUGIN_ROOT}/bin/missing-hook.mjs"',
])('in-memory registration coverage refuses an unscanned command: %s', (command) => {
  const manifest = { hooks: { PreToolUse: [{ hooks: [{ command }] }] } }
  const { result } = scanManifest(manifest, new Set())
  expect(result.problems).toHaveLength(1)
  expect(result.problems[0]).toContain(command)
})

it('unresolved registrations require a reason and an executable serialization proof', async () => {
  const command = `node -e 'process.stdout.write("{}")'`
  const manifest = { hooks: { PreToolUse: [{ hooks: [{ command }] }] } }
  const key = `.claude-plugin/plugin.json:PreToolUse:${command}`
  const proof = { reason: 'The fixture serializes its registered event.', prove: () => {
    const parsed = runScript(scratch(), 'process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:"PreToolUse"}}))')
    expect(parsed.hookSpecificOutput.hookEventName).toBe('PreToolUse')
  } }
  expect(scanManifest(manifest, new Set(), new Map([[key, { ...proof, reason: '' }]])).result.problems).toHaveLength(1)
  const { result } = scanManifest(manifest, new Set(), new Map([[key, proof]]))
  expect(result.problems).toEqual([])
  expect([...result.justified]).toEqual([key])
  await proof.prove()
})

it('automatically covers a newly added emitter outside the current guard names', () => {
  const root = pluginCopy()
  writeFileSync(join(root, 'bin/new-hook.mjs'), 'write({hookSpecificOutput: {additionalContext: "fixture"}})')
  expect(scanPlugin(root, JUSTIFIED).problems).toContainEqual(expect.stringContaining('bin/new-hook.mjs:1: hookSpecificOutput requires'))
})

it('cached scans reread changed source and do not expose mutable results', () => {
  const root = pluginCopy()
  const file = join(root, 'bin/new-hook.mjs')
  const source = 'write({hookSpecificOutput: {hookEventName: "PreToolUse"}})'
  writeFileSync(file, source)
  const first = scanPlugin(root, JUSTIFIED)
  first.problems.push('caller mutation')
  first.justified.clear()
  const second = scanPlugin(root, JUSTIFIED)
  expect(second.problems).toEqual([])
  expect([...second.justified].sort()).toEqual([...JUSTIFIED.keys()].sort())
  writeFileSync(file, source.replace('hookEventName', 'hookEventGone'))
  expect(scanPlugin(root, JUSTIFIED).problems).toContainEqual(expect.stringContaining('bin/new-hook.mjs:1: hookSpecificOutput requires'))
})

it('cached scans recheck changed registration events', () => {
  const root = pluginCopy()
  expect(scanPlugin(root, JUSTIFIED).problems).toEqual([])
  const manifest = join(root, '.claude-plugin/plugin.json')
  const value = JSON.parse(readFileSync(manifest, 'utf8'))
  value.hooks.Stop.push({ hooks: [{ command: 'node "${CLAUDE_PLUGIN_ROOT}/bin/wt-version-guard-hook.mjs"' }] })
  delete value.hooks.PreToolUse
  writeFileSync(manifest, JSON.stringify(value))
  expect(scanPlugin(root, JUSTIFIED).problems).toContainEqual(expect.stringMatching(/wt-version-guard-hook\.mjs:\d+: hookEventName PreToolUse is not a registered event/))
})

it.each(['reason', 'prove'])('cached scans snapshot mutable justification %s', (field) => {
  const root = pluginCopy()
  const key = 'bin/new-hook.mjs:event'
  const entry = { reason: 'Fixture serialization proof.', prove() {} }
  const exceptions = new Map([...JUSTIFIED, [key, entry] as const])
  writeFileSync(join(root, 'bin/new-hook.mjs'), 'write({hookSpecificOutput: {hookEventName: event}})')
  expect(scanPlugin(root, exceptions).problems).toEqual([])
  const original = Reflect.get(entry, field)
  Reflect.set(entry, field, field === 'reason' ? '' : undefined)
  expect(scanPlugin(root, exceptions).problems).toContainEqual(expect.stringContaining('bin/new-hook.mjs:1: non-literal hookEventName requires'))
  Reflect.set(entry, field, original)
  expect([...scanPlugin(root, exceptions).justified]).toContain(key)
})
