// outbound-guard-hooks.test.ts — behavior gates for the two hooks + the scan script moved into
// the plugin tonight (previously project-local at wt-suite/.claude/{hooks,scripts}/):
//   - plugin/bin/wt-outbound-guard-hook.mjs        (PostToolUse + SubagentStop)
//   - plugin/bin/wt-session-start-registry-hook.mjs (SessionStart)
//   - plugin/bin/wt-spawn-registry-scan.mjs         (read-only scan, invoked by the hook above
//     and runnable standalone)
//
// Like plugin-hooks.test.ts, each case drives the REAL script as a child process with a crafted
// stdin payload / fixture file and asserts stdout, stderr, and exit code — the "closest to real"
// option, where a wiring regression (a hook that silently stops firing after a move) hides.

import { spawnSync, files, process, Date, setNow, finalTextIsDeliveredByHarness, workflowRunDirForTranscript } from './helpers/hook-unit-host.mjs'
const { mkdtempSync, writeFileSync, rmSync, readFileSync, existsSync, mkdirSync, utimesSync } = files
const tmpdir = () => '/tmp'
import { join as nativeJoin } from 'node:path'
import { virtualPath } from '../../../test-support/virtual-path.mjs'
const { join } = virtualPath()
import { fileURLToPath } from 'node:url'
import { afterEach, describe, it, expect } from 'vitest'

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const GUARD_HOOK = nativeJoin(REPO_ROOT, 'plugin/bin/wt-outbound-guard-hook.mjs')
const SCAN = nativeJoin(REPO_ROOT, 'plugin/bin/wt-spawn-registry-scan.mjs')
const SESSION_START_HOOK = nativeJoin(REPO_ROOT, 'plugin/bin/wt-session-start-registry-hook.mjs')
const HEARTBEAT_HOOK = nativeJoin(REPO_ROOT, 'plugin/bin/wt-registry-heartbeat-hook.mjs')
const PLUGIN_MANIFEST = nativeJoin(REPO_ROOT, 'plugin/.claude-plugin/plugin.json')

const roots: string[] = []
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})
function mkRoot(tag: string): string {
  const r = mkdtempSync(join(tmpdir(), `wt-outbound-guard-${tag}-`))
  roots.push(r)
  return r
}
/** A fresh, isolated WT_OUTBOUND_GUARD_DIR per test — never shares state across tests. */
function guardEnv(tag: string): { env: NodeJS.ProcessEnv; dir: string } {
  const dir = mkRoot(tag)
  return { env: { ...process.env, WT_OUTBOUND_GUARD_DIR: dir }, dir }
}

// Mirrors the REAL on-disk transcript layout the liveness check reads:
// <CLAUDE_CONFIG_DIR>/projects/<slug(cwd)>/<sessionId>/subagents/agent-X.{meta.json,jsonl} —
// verified against this machine's actual directory structure, not guessed. `transcriptAgeMin`
// controls the sibling `.jsonl`'s mtime (null = no transcript exists at all, e.g. an untrackable
// spawn or a session recorded before this scan existed).
function transcriptEnv(
  tag: string,
  opts: { sessionId: string; cwd: string; name: string; transcriptAgeMin: number | null }
): { env: NodeJS.ProcessEnv; dir: string } {
  const { env, dir } = guardEnv(tag)
  const configDir = mkRoot(`${tag}-config`)
  const slug = opts.cwd.replace(/[^a-zA-Z0-9]/g, '-')
  const subagentsDir = join(configDir, 'projects', slug, opts.sessionId, 'subagents')
  mkdirSync(subagentsDir, { recursive: true })
  if (opts.transcriptAgeMin !== null) {
    const base = join(subagentsDir, `agent-a${opts.name}-deadbeef1234`)
    writeFileSync(`${base}.meta.json`, JSON.stringify({ name: opts.name, agentType: opts.name }))
    writeFileSync(`${base}.jsonl`, '{}\n')
    const mtime = new Date(Date.now() - opts.transcriptAgeMin * 60_000)
    utimesSync(`${base}.jsonl`, mtime, mtime)
  }
  return { env: { ...env, CLAUDE_CONFIG_DIR: configDir }, dir }
}

interface Run {
  stdout: string
  stderr: string
  code: number | null
}
function run(script: string, payload: unknown, env: NodeJS.ProcessEnv): Run {
  const res = spawnSync(process.execPath, [script], { input: JSON.stringify(payload), encoding: 'utf8', env })
  return { stdout: (res.stdout ?? '').trim(), stderr: (res.stderr ?? '').trim(), code: res.status }
}
function runNoInput(script: string, args: string[], env: NodeJS.ProcessEnv): Run {
  const res = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env })
  return { stdout: (res.stdout ?? '').trim(), stderr: (res.stderr ?? '').trim(), code: res.status }
}

it('the hook writes one spawn envelope consumed by the scan entry', () => {
  const { dir, env } = guardEnv('entry-roundtrip')
  const result = run(GUARD_HOOK, { hook_event_name: 'PostToolUse', tool_name: 'Agent', session_id: 'synthetic',
    tool_input: { name: 'worker', description: 'fixture work' }, tool_response: { agent_id: 'child' } }, env)
  expect(result).toEqual({ code: 0, stdout: '', stderr: '' })
  expect(JSON.parse(readFileSync(join(dir, 'synthetic.jsonl'), 'utf8'))).toMatchObject({
    t: 'spawn', parentName: '(main-loop)', child: 'child', childName: 'worker', purpose: 'fixture work' })
  const scan = runNoInput(SCAN, ['--session', 'synthetic', '--json'], env)
  expect(scan.code).toBe(0)
  expect(JSON.parse(scan.stdout)).toMatchObject({ totalSpawns: 1, open: 1, flagged: [] })
})

// A session that holds SEVERAL workflow runs (the ordinary state of a long session) — the
// Workflow tool hands hooks the SESSION transcript, so the run must be found by the agent's
// own transcript file inside one of the run directories, never by "there is exactly one run".
function multiRunWorkflowLayout(tag: string, agentId: string): { transcriptPath: string } {
  const root = mkRoot(tag)
  const sessionPath = join(root, 'session.jsonl')
  writeFileSync(sessionPath, '{}\n')
  const workflows = join(root, 'session', 'subagents', 'workflows')
  mkdirSync(join(workflows, 'wf_older'), { recursive: true })
  mkdirSync(join(workflows, 'wf_current'), { recursive: true })
  mkdirSync(join(workflows, 'wf_oldest'), { recursive: true })
  writeFileSync(join(workflows, 'wf_current', `agent-${agentId}.jsonl`), '{}\n')
  return { transcriptPath: sessionPath }
}

function workflowRunLayout(tag: string, agentId = 'agent-workflow-path'): { transcriptPath: string } {
  const root = mkRoot(tag)
  const sessionPath = join(root, 'session.jsonl')
  writeFileSync(sessionPath, '{}\n')
  const runDir = join(root, 'session', 'subagents', 'workflows', 'wf_demo')
  mkdirSync(runDir, { recursive: true })
  writeFileSync(join(runDir, `agent-${agentId}.jsonl`), '{}\n')
  return { transcriptPath: sessionPath }
}

const stopPayload = (agentId: string | undefined, sessionId: string, agentType = 'some-agent') => ({
  hook_event_name: 'SubagentStop',
  ...(agentId !== undefined ? { agent_id: agentId } : {}),
  agent_type: agentType,
  session_id: sessionId,
})
const outboundPayload = (agentId: string, sessionId: string, tool: 'SendMessage' | 'Write', agentType = 'some-agent') => ({
  hook_event_name: 'PostToolUse',
  tool_name: tool,
  agent_id: agentId,
  agent_type: agentType,
  session_id: sessionId,
})
const sendMessagePayload = (
  agentId: string, sessionId: string, message: unknown, agentType = 'some-agent'
) => ({
  hook_event_name: 'PostToolUse',
  tool_name: 'SendMessage',
  agent_id: agentId,
  agent_type: agentType,
  session_id: sessionId,
  tool_input: { to: 'main', message },
})
const spawnPayload = (
  sessionId: string,
  opts: { parentAgentId?: string; childId: string; name: string; subagentType?: string }
) => ({
  hook_event_name: 'PostToolUse',
  tool_name: 'Agent',
  ...(opts.parentAgentId !== undefined ? { agent_id: opts.parentAgentId } : {}),
  session_id: sessionId,
  tool_input: { name: opts.name, subagent_type: opts.subagentType, description: 'a purpose' },
  tool_response: { agent_id: opts.childId },
})

// --------------------------------------------------------------------------
// wt-outbound-guard-hook.mjs — item 1 (spawn edges) + item 2 (nudge on silence)
// --------------------------------------------------------------------------
describe('wt-outbound-guard-hook — spawn edges, delivery detection, one nudge per arc', () => {
  it('records explicit pilot ownership cardIds and omits the field without an assignment', () => {
    const { env, dir } = guardEnv('pilot-card-ids')
    const payload = spawnPayload('sess-card-ids', { childId: 'a0123456789abcdef', name: '', subagentType: 'pilot' })
    run(GUARD_HOOK, { ...payload, tool_input: { ...payload.tool_input, prompt: 'PILOT-CARD: 9000000000000000001' } }, env)
    run(GUARD_HOOK, { ...payload, tool_input: { ...payload.tool_input, prompt: 'Dependency card: 9000000000000000002' } }, env)
    const records = readFileSync(join(dir, 'sess-card-ids.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l))
    expect(records[0].cardIds).toEqual(['9000000000000000001'])
    expect(records[1]).not.toHaveProperty('cardIds')
  })
  // POSITIVE CONTROL FIRST: prove a silent subagent DOES produce a nudge before trusting any
  // "silence" result elsewhere in this suite (a broken invocation and a genuine non-match both
  // look like "no output" otherwise).
  it('POSITIVE CONTROL: nudges a subagent that delivered NOTHING before its SubagentStop', () => {
    const { env } = guardEnv('nudge-control')
    const r = run(GUARD_HOOK, stopPayload('agent-silent-1', 'sess-1'), env)
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('OUTBOUND CHECK')
    expect(r.stderr).toContain('nothing you produced has left your transcript')
  })

  it('stays SILENT for a subagent that sent a SendMessage before its SubagentStop', () => {
    const { env } = guardEnv('delivered-sendmessage')
    const out = run(GUARD_HOOK, outboundPayload('agent-2', 'sess-2', 'SendMessage'), env)
    expect(out.stdout).toBe('')
    expect(out.code).toBe(0)
    const stop = run(GUARD_HOOK, stopPayload('agent-2', 'sess-2'), env)
    expect(stop.stderr).toBe('')
    expect(stop.code).toBe(0)
  })

  // Writing a working file is not reporting, and the file-report contract requires BOTH halves:
  // the file written AND the one line saying it exists. An agent that wrote and went silent has
  // broken that contract, not half-satisfied it — so a Write must NOT buy silence from the guard.
  it('still NUDGES a subagent that only wrote a file and never sent a message', () => {
    const { env } = guardEnv('wrote-but-never-sent')
    run(GUARD_HOOK, outboundPayload('agent-3', 'sess-3', 'Write'), env)
    const stop = run(GUARD_HOOK, stopPayload('agent-3', 'sess-3'), env)
    expect(stop.stderr).toContain('OUTBOUND CHECK')
    expect(stop.code).toBe(2)
  })

  it('NEVER nudges the main loop (no agent_id) even on its own Stop', () => {
    const { env } = guardEnv('main-loop')
    const r = run(GUARD_HOOK, { hook_event_name: 'Stop', session_id: 'sess-4' }, env)
    expect(r.stdout).toBe('')
    expect(r.stderr).toBe('')
    expect(r.code).toBe(0)
  })

  it('FAILS BEFORE THE FIX: stays SILENT for a fenced leaf type on Stop because its final text is the delivery channel', () => {
    const { env } = guardEnv('fenced-leaf-stop')
    const r = run(
      GUARD_HOOK,
      { hook_event_name: 'Stop', agent_id: 'agent-leaf-ro', agent_type: 'workflow-toolbox:leaf-readonly', session_id: 'sess-leaf-stop' },
      env,
    )
    expect(r.code, `expected fenced leaf to pass; stderr: ${r.stderr}`).toBe(0)
    expect(r.stdout).toBe('')
    expect(r.stderr).toBe('')
  })

  it('FAILS BEFORE THE FIX: stays SILENT for a workflow-tool envelope Stop because it has no SendMessage tool', () => {
    const { env } = guardEnv('workflow-envelope-stop')
    const r = run(
      GUARD_HOOK,
      { hook_event_name: 'Stop', agent_id: 'agent-envelope', agent_type: 'workflow-toolbox:opencode-envelope', session_id: 'sess-envelope-stop' },
      env,
    )
    expect(r.code, `expected workflow envelope to pass; stderr: ${r.stderr}`).toBe(0)
    expect(r.stdout).toBe('')
    expect(r.stderr).toBe('')
  })

  it('FAILS BEFORE THE FIX: stays SILENT for a Stop with no agent_type when transcript_path has the workflow-run layout', () => {
    const { env } = guardEnv('workflow-path-stop')
    const { transcriptPath } = workflowRunLayout('workflow-path-layout')
    const r = run(
      GUARD_HOOK,
      { hook_event_name: 'Stop', agent_id: 'agent-workflow-path', session_id: 'sess-workflow-path', transcript_path: transcriptPath },
      env,
    )
    expect(r.code, `expected workflow-path Stop to pass; stderr: ${r.stderr}`).toBe(0)
    expect(r.stdout).toBe('')
    expect(r.stderr).toBe('')
  })

  it('FAILS BEFORE THE FIX: stays SILENT for the harness label agent_type "workflow-subagent" (a Workflow-tool subagent on Path A)', () => {
    const { env } = guardEnv('workflow-subagent-label')
    const r = run(
      GUARD_HOOK,
      { hook_event_name: 'SubagentStop', agent_id: 'agent-prov-check', agent_type: 'workflow-subagent', session_id: 'sess-wsl' },
      env,
    )
    expect(r.code, `expected the harness-labelled workflow subagent to pass; stderr: ${r.stderr}`).toBe(0)
    expect(r.stdout).toBe('')
    expect(r.stderr).toBe('')
  })

  it('FAILS BEFORE THE FIX: stays SILENT when the SESSION transcript holds several runs and one of them carries this agent', () => {
    const { env } = guardEnv('multi-run-member')
    const { transcriptPath } = multiRunWorkflowLayout('multi-run-member-layout', 'abc123member')
    const r = run(
      GUARD_HOOK,
      { hook_event_name: 'SubagentStop', agent_id: 'abc123member', session_id: 'sess-multi', transcript_path: transcriptPath },
      env,
    )
    expect(r.code, `expected the run member to pass; stderr: ${r.stderr}`).toBe(0)
    expect(r.stdout).toBe('')
    expect(r.stderr).toBe('')
  })

  it('discriminator: several runs and NONE carries this agent => the guard still fires (the exemption is by membership, not by layout)', () => {
    const { env } = guardEnv('multi-run-stranger')
    const { transcriptPath } = multiRunWorkflowLayout('multi-run-stranger-layout', 'someoneelse')
    const r = run(
      GUARD_HOOK,
      { hook_event_name: 'Stop', agent_id: 'agent-stranger', agent_type: 'pilot', session_id: 'sess-multi-stranger', transcript_path: transcriptPath },
      env,
    )
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('OUTBOUND CHECK')
  })

  it('pilot remains unchanged: a silent pilot Stop still triggers the outbound guard', () => {
    const { env } = guardEnv('pilot-stop')
    const r = run(
      GUARD_HOOK,
      { hook_event_name: 'Stop', agent_id: 'agent-pilot-1', agent_type: 'pilot', session_id: 'sess-pilot-stop' },
      env,
    )
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('OUTBOUND CHECK')
  })

  it('records a spawn edge when the MAIN LOOP launches an agent (Agent tool, no agent_id)', () => {
    const { env, dir } = guardEnv('spawn-from-main')
    const r = run(GUARD_HOOK, spawnPayload('sess-5', { childId: 'achild-abc123def456', name: 'my-worker' }), env)
    expect(r.code).toBe(0)
    const file = join(dir, 'sess-5.jsonl')
    expect(existsSync(file)).toBe(true)
    const records = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)
    const spawn = records.find((rec) => rec.t === 'spawn')
    expect(spawn, `no spawn record in ${JSON.stringify(records)}`).toBeTruthy()
    expect(spawn!.parentName).toBe('(main-loop)')
    expect(spawn!.name).toBe('my-worker')
  })

  it('records a spawn edge when a SUB-AGENT launches another agent (Task tool, agent_id present)', () => {
    const { env, dir } = guardEnv('spawn-from-subagent')
    const r = run(
      GUARD_HOOK,
      { ...spawnPayload('sess-6', { childId: 'achild-2', name: 'nested-worker' }), tool_name: 'Task', agent_id: 'aparent-9f8e7d6c5b4a' },
      env
    )
    expect(r.code).toBe(0)
    const records = readFileSync(join(dir, 'sess-6.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)
    const spawn = records.find((rec) => rec.t === 'spawn')
    expect(spawn!.parentName).toBe('parent') // normalizeName("aparent-9f8e7d6c5b4a") -> "parent"
    expect(spawn!.name).toBe('nested-worker')
  })

  // FAILS BEFORE THE FIX: normalizeName() used to strip ANY leading "a" unconditionally,
  // so an explicit agent name that happens to start with "a" (no trailing hex suffix, i.e.
  // not an agent-id at all) came out truncated ("archeo-disk" -> "rcheo-disk"), silently
  // breaking registry correlation for that agent. The invariant: an explicit name survives
  // UNCHANGED regardless of its first character. Paired below with the agent-id-shape case
  // (prefix + trailing hex DOES get stripped) so a fix that shifted the boundary the other
  // way would fail one of the two.
  it('an explicit agent NAME (no hex-id suffix) starting with "a" is preserved verbatim', () => {
    for (const name of ['archeo-disk', 'ancre-1530', 'apple', 'zebra']) {
      const { env, dir } = guardEnv(`explicit-name-${name}`)
      const r = run(
        GUARD_HOOK,
        { ...spawnPayload('sess-name', { childId: 'achild-3', name: 'child' }), tool_name: 'Task', agent_id: name },
        env
      )
      expect(r.code).toBe(0)
      const records = readFileSync(join(dir, 'sess-name.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)
      const spawn = records.find((rec) => rec.t === 'spawn')
      expect(spawn!.parentName, `normalizeName(${JSON.stringify(name)}) must stay "${name}"`).toBe(name)
    }
  })

  // The other direction of the same invariant, restated explicitly: a REAL agent-id
  // (prefix + trailing 12+ hex chars) still gets stripped to its bare name.
  it('a real agent-id (prefix + trailing hex) is still normalized to its bare name', () => {
    const { env, dir } = guardEnv('agent-id-shape')
    const r = run(
      GUARD_HOOK,
      { ...spawnPayload('sess-idshape', { childId: 'achild-4', name: 'child' }), tool_name: 'Task', agent_id: 'aarcheo-disk-2ad53e92c1b0' },
      env
    )
    expect(r.code).toBe(0)
    const records = readFileSync(join(dir, 'sess-idshape.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)
    const spawn = records.find((rec) => rec.t === 'spawn')
    expect(spawn!.parentName).toBe('archeo-disk')
  })

  // B2 extension: capture "what effort was REQUESTED at the spawn call", named effortRequested
  // (never `effort`) so a null does not misread as "no effort applies" — real effort mostly
  // comes from the agent DEFINITION's frontmatter, not this call. The Agent tool exposes no
  // `effort` parameter today, so this reads null everywhere until the tool grows one.
  it('B2: records effortRequested as null when the spawn tool_input carries no effort field (today\'s case)', () => {
    const { env, dir } = guardEnv('effort-absent')
    const r = run(GUARD_HOOK, spawnPayload('sess-effort-absent', { childId: 'achild-ea', name: 'worker-ea' }), env)
    expect(r.code).toBe(0)
    const records = readFileSync(join(dir, 'sess-effort-absent.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)
    const spawn = records.find((rec) => rec.t === 'spawn')
    expect(spawn).toHaveProperty('effortRequested')
    expect(spawn!.effortRequested).toBeNull()
  })

  it('B2: records the effortRequested VALUE when the spawn tool_input carries one (future-proofing)', () => {
    const { env, dir } = guardEnv('effort-present')
    const payload = { ...spawnPayload('sess-effort-present', { childId: 'achild-ep', name: 'worker-ep' }) }
    ;(payload.tool_input as Record<string, unknown>).effort = 'high'
    const r = run(GUARD_HOOK, payload, env)
    expect(r.code).toBe(0)
    const records = readFileSync(join(dir, 'sess-effort-present.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)
    const spawn = records.find((rec) => rec.t === 'spawn')
    expect(spawn!.effortRequested).toBe('high')
  })

  // FAILS BEFORE THE FIX: an unnamed spawn's tool_response carries the raw agent id (e.g.
  // "a2600ff39954b6472"), and normalizeName() strips its leading "a" into something that LOOKS
  // like a valid handle ("2600ff39954b6472"). But the agent later reports under its agent_type
  // ("general-purpose") on its 'out'/'stop' records, which never matches that fabricated id-based
  // name — so the spawn can never be marked accounted for. It must be marked untrackable instead,
  // exactly like a spawn with no child id at all.
  it('an UNNAMED spawn is marked untrackable, never given a fabricated id-derived name', () => {
    const { env, dir } = guardEnv('spawn-unnamed')
    const r = run(
      GUARD_HOOK,
      {
        hook_event_name: 'PostToolUse',
        tool_name: 'Agent',
        session_id: 'sess-unnamed',
        tool_input: { subagent_type: 'general-purpose', description: 'a purpose' }, // no `name`
        tool_response: { agent_id: 'a2600ff39954b6472' },
      },
      env
    )
    expect(r.code).toBe(0)
    const records = readFileSync(join(dir, 'sess-unnamed.jsonl'), 'utf8').trim().split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>)
    const spawn = records.find((rec) => rec.t === 'spawn')
    expect(spawn!.name).toBeNull()
    expect(spawn!.childName).toBeNull() // never fabricated from the raw child id
    expect(spawn!.untrackable).toBe(true)
  })

  it('nudges only ONCE per arc: a second SubagentStop for the same still-silent agent stays quiet', () => {
    const { env } = guardEnv('once-per-arc')
    const first = run(GUARD_HOOK, stopPayload('agent-7', 'sess-7'), env)
    expect(first.code).toBe(2)
    const second = run(GUARD_HOOK, stopPayload('agent-7', 'sess-7'), env)
    expect(second.stderr).toBe('')
    expect(second.code).toBe(0)
  })

  it('never throws: malformed stdin exits 0 silently', () => {
    const { env } = guardEnv('malformed')
    const res = spawnSync(process.execPath, [GUARD_HOOK], { input: 'not json', encoding: 'utf8', env })
    expect((res.stdout ?? '').trim()).toBe('')
    expect(res.status).toBe(0)
  })
})

// --------------------------------------------------------------------------
// Duplicate hook registration — nothing stops an adopter registering this hook at BOTH plugin
// and project level, which fires every event TWICE. The log stays append-only (never skip a
// write); these cases prove the READ-side collapse makes the doubled stream behave exactly like
// the single-fire stream.
// --------------------------------------------------------------------------
describe('wt-outbound-guard-hook — tolerates a duplicate-registered hook firing every event twice', () => {
  it('DUPLICATE STREAM: doubled SendMessage + doubled stop stays silent, same as single-fire delivery', () => {
    const { env } = guardEnv('dup-delivered')
    run(GUARD_HOOK, outboundPayload('agent-dup1', 'sess-dup1', 'SendMessage'), env)
    run(GUARD_HOOK, outboundPayload('agent-dup1', 'sess-dup1', 'SendMessage'), env) // duplicate fire
    const stop1 = run(GUARD_HOOK, stopPayload('agent-dup1', 'sess-dup1'), env)
    const stop2 = run(GUARD_HOOK, stopPayload('agent-dup1', 'sess-dup1'), env) // duplicate fire
    expect(stop1.code).toBe(0)
    expect(stop1.stderr).toBe('')
    expect(stop2.code).toBe(0)
    expect(stop2.stderr).toBe('')
  })

  it('DUPLICATE STREAM: doubled stop with NO delivery nudges exactly once, not twice', () => {
    const { env } = guardEnv('dup-silent')
    const first = run(GUARD_HOOK, stopPayload('agent-dup2', 'sess-dup2'), env)
    const dup = run(GUARD_HOOK, stopPayload('agent-dup2', 'sess-dup2'), env) // duplicate fire, same real stop
    expect(first.code).toBe(2)
    expect(first.stderr).toContain('OUTBOUND CHECK')
    expect(dup.code).toBe(0) // the duplicate of that SAME stop must not nudge again
    expect(dup.stderr).toBe('')
  })

  // FAILS BEFORE THE FIX, PASSES AFTER: a duplicate 'stop' record left over from an EARLIER arc
  // shifts `stopIdx` (see the guard's own header comment) so a later, genuinely-silent retry gets
  // nudged a SECOND time. Reproduced by seeding arc 0 directly (stop, nudged, duplicate-stop, all
  // timestamped far in the past) so the live retry below is unambiguously a new, separate event —
  // no reliance on real-time sleeps.
  it('FAILS BEFORE THE FIX: a stale duplicate stop from an earlier arc must not cause a second nudge on a later silent retry', () => {
    const { env, dir } = guardEnv('dup-cross-arc')
    const file = join(dir, 'sess-dup3.jsonl')
    const t0 = Date.now() - 10 * 60_000 // 10 minutes ago
    writeFileSync(
      file,
      [
        JSON.stringify({ t: 'stop', agentId: 'agent-dup3', name: 'agent-dup3', event: 'SubagentStop', at: new Date(t0).toISOString() }),
        JSON.stringify({ t: 'nudged', agentId: 'agent-dup3', name: 'agent-dup3', event: 'SubagentStop', at: new Date(t0 + 1).toISOString() }),
        // the duplicate stop, recorded by the SAME real event via the second hook registration
        JSON.stringify({ t: 'stop', agentId: 'agent-dup3', name: 'agent-dup3', event: 'SubagentStop', at: new Date(t0 + 2).toISOString() }),
      ].join('\n') + '\n'
    )

    // The real retry after the nudge, still delivering nothing. Doubled too, as a duplicate
    // registration would double-fire this stop as well.
    const retry = run(GUARD_HOOK, stopPayload('agent-dup3', 'sess-dup3'), env)
    const retryDup = run(GUARD_HOOK, stopPayload('agent-dup3', 'sess-dup3'), env)
    expect(retry.code, `expected no second nudge; stderr: ${retry.stderr}`).toBe(0)
    expect(retry.stderr).toBe('')
    expect(retryDup.code).toBe(0)
    expect(retryDup.stderr).toBe('')
  })
})

// --------------------------------------------------------------------------
// WAITING-FOR — card #1828634670422557855: an agent about to go silent can declare, in its own
// SendMessage, what it is waiting for, so the registry alone (no correlation) can answer "what is
// this silent agent blocked on". Write side lives in wt-outbound-guard-hook.mjs; the read side
// (wt-spawn-registry-scan.mjs) is covered further below.
// --------------------------------------------------------------------------
describe('wt-outbound-guard-hook — WAITING-FOR declaration (write side)', () => {
  it('a SendMessage whose first line is "WAITING-FOR: <artifact> @ <path>" writes a waiting record', () => {
    const { env, dir } = guardEnv('waiting-basic')
    const r = run(
      GUARD_HOOK,
      sendMessagePayload('agent-w1', 'sess-w1', 'WAITING-FOR: run wf_abc123 @ /tmp/runs/wf_abc123.json\n\nrest of the heads-up'),
      env
    )
    expect(r.code).toBe(0)
    const records = readFileSync(join(dir, 'sess-w1.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)
    const waiting = records.find((rec) => rec.t === 'waiting')
    expect(waiting, `no waiting record in ${JSON.stringify(records)}`).toBeTruthy()
    expect(waiting).toMatchObject({ artifact: 'run wf_abc123', path: '/tmp/runs/wf_abc123.json' })
    // still records the ordinary 'out' too -- WAITING-FOR is additive, not a replacement
    expect(records.some((rec) => rec.t === 'out')).toBe(true)
  })

  it('a plain SendMessage with no WAITING-FOR line writes NO waiting record', () => {
    const { env, dir } = guardEnv('waiting-absent')
    run(GUARD_HOOK, sendMessagePayload('agent-w2', 'sess-w2', 'just a normal heads-up, nothing pending'), env)
    const records = readFileSync(join(dir, 'sess-w2.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)
    expect(records.some((rec) => rec.t === 'waiting')).toBe(false)
  })

  it('a structured protocol message (object, not a string) never crashes and writes NO waiting record', () => {
    const { env, dir } = guardEnv('waiting-structured')
    const r = run(
      GUARD_HOOK,
      sendMessagePayload('agent-w3', 'sess-w3', { type: 'shutdown_request', reason: 'done' }),
      env
    )
    expect(r.code).toBe(0)
    const records = readFileSync(join(dir, 'sess-w3.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)
    expect(records.some((rec) => rec.t === 'waiting')).toBe(false)
    expect(records.some((rec) => rec.t === 'out')).toBe(true) // the send itself is still recorded
  })

  // FAILS BEFORE A FIX THAT ACCUMULATES/TOGGLES INSTEAD OF POSING: the same real event fired
  // TWICE (a hook registered at both plugin and project level) must leave the registry in
  // EXACTLY the state a single fire would -- this is the idempotence invariant from BRIEF B2,
  // proven by actually firing the hook twice, never by re-reading the code.
  it('B2 IDEMPOTENCE LOCK: firing the SAME SendMessage event twice leaves the same waiting state as firing it once', () => {
    const singleFireDir = mkRoot('waiting-idem-single')
    const doubleFireDir = mkRoot('waiting-idem-double')
    const payload = sendMessagePayload('agent-idem', 'sess-idem', 'WAITING-FOR: the nightly build @ /var/log/build.log')

    run(GUARD_HOOK, payload, { ...process.env, WT_OUTBOUND_GUARD_DIR: singleFireDir })

    run(GUARD_HOOK, payload, { ...process.env, WT_OUTBOUND_GUARD_DIR: doubleFireDir })
    run(GUARD_HOOK, payload, { ...process.env, WT_OUTBOUND_GUARD_DIR: doubleFireDir }) // duplicate fire, same real event

    const readWaiting = (dir: string) =>
      readFileSync(join(dir, 'sess-idem.jsonl'), 'utf8').trim().split('\n')
        .map((l) => JSON.parse(l) as Record<string, unknown>)
        .filter((rec) => rec.t === 'waiting')

    const single = readWaiting(singleFireDir)
    const double = readWaiting(doubleFireDir)
    // The double-fired log may carry more RAW lines (append-only, nothing is skipped), but the
    // DERIVED state -- the set of distinct (artifact, path) values ever declared -- must be
    // identical: posing the same fact twice is not a new fact.
    expect(double.length).toBeGreaterThanOrEqual(single.length)
    const distinct = (recs: Array<Record<string, unknown>>) =>
      new Set(recs.map((r) => JSON.stringify({ artifact: r.artifact, path: r.path })))
    expect(distinct(double)).toEqual(distinct(single))
  })
})

// --------------------------------------------------------------------------
// wt-spawn-registry-scan.mjs — read-only reader of the registry the hook above writes
// --------------------------------------------------------------------------
describe('wt-spawn-registry-scan.mjs — reports what is unaccounted for', () => {
  it('exits 2 when no registry directory exists', () => {
    const dir = join(mkRoot('scan-none'), 'nonexistent')
    const r = runNoInput(SCAN, [], { ...process.env, WT_OUTBOUND_GUARD_DIR: dir })
    expect(r.code).toBe(2)
    expect(r.stdout).toContain('No registry')
  })

  it('exits 0 when every spawned agent has a recorded stop', () => {
    const dir = mkRoot('scan-clean')
    const now = new Date().toISOString()
    writeFileSync(
      join(dir, 'sess.jsonl'),
      [
        JSON.stringify({ t: 'spawn', parentName: '(main-loop)', childName: 'done-worker', name: 'done-worker', at: now }),
        JSON.stringify({ t: 'stop', name: 'done-worker', at: now }),
      ].join('\n') + '\n'
    )
    const r = runNoInput(SCAN, [], { ...process.env, WT_OUTBOUND_GUARD_DIR: dir })
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('Nothing open.') // 0 open agents (all stopped) => this branch, not "Nothing to ask about"
  })

  // FAILS BEFORE THE FIX — reproduces the exact real production sequence (registry excerpt from
  // 2026-07-26): an UNNAMED spawn, whose child later reports and stops under its agent_type
  // ("general-purpose"), never sharing a name with the spawn record. This must be reported as
  // untrackable, never as an open-and-silent ghost — even though it actually finished 9+ hours
  // ago. Also proves backward compatibility: this record is written in the OLD (buggy) format,
  // exactly as it sits in an already-written registry file — `childName` is the fabricated
  // id-derived value, `name` is null. The scan must recognize it as untrackable from `name`
  // alone, not crash, and not fabricate an entry.
  it('an old-format UNNAMED spawn that actually finished is reported as untrackable, never as an open ghost', () => {
    const dir = mkRoot('scan-unnamed-finished')
    writeFileSync(
      join(dir, 'sess.jsonl'),
      [
        JSON.stringify({
          t: 'spawn', parent: '(main-loop)', parentName: '(main-loop)',
          child: 'a2600ff39954b6472', childName: '2600ff39954b6472', name: null,
          subagentType: 'general-purpose', model: 'haiku', purpose: "Record tonight's delivery on the board",
          at: '2026-07-26T22:31:52.233Z',
        }),
        JSON.stringify({ t: 'out', agentId: 'a2600ff39954b6472', name: 'general-purpose', tool: 'SendMessage', at: '2026-07-26T22:32:55.347Z' }),
        JSON.stringify({ t: 'stop', agentId: 'a2600ff39954b6472', name: 'general-purpose', event: 'SubagentStop', at: '2026-07-26T22:32:57.904Z' }),
      ].join('\n') + '\n'
    )
    const r = runNoInput(SCAN, ['--quiet-min', '20', '--json'], { ...process.env, WT_OUTBOUND_GUARD_DIR: dir })
    expect(r.code, `expected no ghost; stdout: ${r.stdout}`).toBe(0)
    const parsed = JSON.parse(r.stdout) as { open: number; flagged: unknown[]; untrackable: number }
    expect(parsed.open).toBe(0)
    expect(parsed.flagged).toHaveLength(0)
    expect(parsed.untrackable).toBe(1)
  })

  // FAILS BEFORE THE FIX — reproduces the EXACT real production record shape from the s-fence-125
  // incident (2026-08-02, atlassian-cli session, journal cc4e1f93-...): a NAMED, trackable spawn
  // (name given explicitly at spawn time) whose SubagentStop records nonetheless carry
  // name:"general-purpose" (the underlying subagent_type), never "s-fence-125" (the explicit
  // name). This is NOT the untrackable-unnamed-spawn case tested above — the spawn record has a
  // real name and a real child id; only the STOP records are keyed wrong. Name-only correlation
  // (`stopped = lastByName('stop')`) never matches "s-fence-125", so the entry stays open forever
  // even though the agent completed, sent a message, and was nudged normally — matching the
  // measured incident (a neighboring session lost over an hour to this alert). The raw `agentId`
  // on every stop/out/nudged record DOES equal the spawn's raw `child` id, which is the fact the
  // fix must use.
  it('a NAMED spawn whose SubagentStop reports agent_type (not the name) is still recognized as accounted for, via raw-id correlation', () => {
    const dir = mkRoot('scan-name-mismatch')
    writeFileSync(
      join(dir, 'sess.jsonl'),
      [
        JSON.stringify({
          t: 'spawn', parent: '(main-loop)', parentName: '(main-loop)',
          child: 'aa877ce816e0c2b0f', childName: 's-fence-125', name: 's-fence-125',
          subagentType: 'general-purpose', model: 'sonnet', purpose: 'Implement write fence #125',
          at: '2026-08-02T11:25:25.426Z',
        }),
        JSON.stringify({ t: 'stop', agentId: 'aa877ce816e0c2b0f', name: 'general-purpose', event: 'SubagentStop', at: '2026-08-02T11:42:57.492Z' }),
        JSON.stringify({ t: 'nudged', agentId: 'aa877ce816e0c2b0f', name: 'general-purpose', event: 'SubagentStop', at: '2026-08-02T11:42:57.492Z' }),
        JSON.stringify({ t: 'out', agentId: 'aa877ce816e0c2b0f', name: 'general-purpose', tool: 'SendMessage', at: '2026-08-02T11:43:08.206Z' }),
        JSON.stringify({ t: 'stop', agentId: 'aa877ce816e0c2b0f', name: 'general-purpose', event: 'SubagentStop', at: '2026-08-02T11:43:13.649Z' }),
      ].join('\n') + '\n'
    )
    const r = runNoInput(SCAN, ['--quiet-min', '20', '--json'], { ...process.env, WT_OUTBOUND_GUARD_DIR: dir })
    expect(r.code, `expected s-fence-125 accounted for; stdout: ${r.stdout}`).toBe(0)
    const parsed = JSON.parse(r.stdout) as { open: number; flagged: unknown[] }
    expect(parsed.open).toBe(0)
    expect(parsed.flagged).toHaveLength(0)
  })

  it('exits 1 and names an agent that is OPEN and silent past the threshold', () => {
    const dir = mkRoot('scan-flagged')
    const longAgo = new Date(Date.now() - 45 * 60_000).toISOString() // 45 min ago
    writeFileSync(
      join(dir, 'sess.jsonl'),
      JSON.stringify({
        t: 'spawn', parentName: '(main-loop)', childName: 'stuck-worker', name: 'stuck-worker',
        purpose: 'investigate the thing', at: longAgo,
      }) + '\n'
    )
    const r = runNoInput(SCAN, ['--quiet-min', '20'], { ...process.env, WT_OUTBOUND_GUARD_DIR: dir })
    expect(r.code).toBe(1)
    expect(r.stdout).toContain('stuck-worker')
    expect(r.stdout).toContain('worth asking about')
  })

  // B1 extension: the untrackable block must NAME what each entry was doing, not just count them
  // — a bare number with no set. Property over the WHOLE family, not a fixed list of known cases.
  it('B1: names purpose/type/model for EVERY untrackable entry, not a fixed enumeration', () => {
    const dir = mkRoot('untrackable-detail')
    const entries = [
      { subagentType: 'general-purpose', model: 'haiku', purpose: "Record tonight's delivery on the board" },
      { subagentType: 'Explore', model: 'sonnet', purpose: 'map the auth module' },
      { subagentType: 'claude', model: 'opus', purpose: 'triage the incident' },
    ]
    writeFileSync(
      join(dir, 'sess.jsonl'),
      entries
        .map((e, i) =>
          JSON.stringify({
            t: 'spawn', parent: '(main-loop)', parentName: '(main-loop)',
            child: `achild-${i}`, childName: `childname-${i}`, name: null,
            subagentType: e.subagentType, model: e.model, purpose: e.purpose,
            at: new Date(Date.now() - (i + 1) * 60_000).toISOString(),
          })
        )
        .join('\n') + '\n'
    )
    const r = runNoInput(SCAN, [], { ...process.env, WT_OUTBOUND_GUARD_DIR: dir })
    expect(r.code).toBe(0) // untrackable entries never count as open/flagged
    for (const e of entries) {
      expect(r.stdout).toContain(e.subagentType)
      expect(r.stdout).toContain(e.model)
      expect(r.stdout).toContain(e.purpose)
    }
    // still says plainly that this scan is blind to whether they ended — naming the purpose must
    // not read as "these are tracked after all"
    expect(r.stdout).toContain('blind to whether they ended')
  })

  it('B1: an untrackable entry with NO purpose is rendered legibly, not blank', () => {
    const dir = mkRoot('untrackable-no-purpose')
    writeFileSync(
      join(dir, 'sess.jsonl'),
      JSON.stringify({
        t: 'spawn', parent: '(main-loop)', parentName: '(main-loop)',
        child: 'achild-np', childName: 'childname-np', name: null,
        subagentType: 'general-purpose', model: null, purpose: null,
        at: new Date().toISOString(),
      }) + '\n'
    )
    const r = runNoInput(SCAN, [], { ...process.env, WT_OUTBOUND_GUARD_DIR: dir })
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('general-purpose')
    expect(r.stdout).toContain('no purpose recorded')
  })

  it('B1: --json also carries untrackableDetail (subagentType/model/purpose/spawnedAt)', () => {
    const dir = mkRoot('untrackable-json')
    writeFileSync(
      join(dir, 'sess.jsonl'),
      JSON.stringify({
        t: 'spawn', parent: '(main-loop)', parentName: '(main-loop)',
        child: 'achild-j', childName: 'childname-j', name: null,
        subagentType: 'general-purpose', model: 'haiku', purpose: 'a json-mode purpose',
        at: '2026-07-26T22:31:52.233Z',
      }) + '\n'
    )
    const r = runNoInput(SCAN, ['--json'], { ...process.env, WT_OUTBOUND_GUARD_DIR: dir })
    const parsed = JSON.parse(r.stdout) as {
      untrackable: number
      untrackableDetail: Array<{ subagentType: string | null; model: string | null; purpose: string | null; spawnedAt: string }>
    }
    expect(parsed.untrackable).toBe(1)
    expect(parsed.untrackableDetail).toHaveLength(1)
    expect(parsed.untrackableDetail[0]).toMatchObject({
      subagentType: 'general-purpose', model: 'haiku', purpose: 'a json-mode purpose', spawnedAt: '2026-07-26T22:31:52.233Z',
    })
  })

  it('does not double-list the same agent when a duplicate-registered hook double-fires the spawn record', () => {
    const dir = mkRoot('scan-dup-spawn')
    const now = new Date().toISOString()
    writeFileSync(
      join(dir, 'sess.jsonl'),
      [
        JSON.stringify({ t: 'spawn', parentName: '(main-loop)', childName: 'dup-worker', name: 'dup-worker', at: now }),
        JSON.stringify({ t: 'spawn', parentName: '(main-loop)', childName: 'dup-worker', name: 'dup-worker', at: now }), // duplicate fire
      ].join('\n') + '\n'
    )
    const r = runNoInput(SCAN, ['--quiet-min', '0', '--json'], { ...process.env, WT_OUTBOUND_GUARD_DIR: dir })
    const parsed = JSON.parse(r.stdout) as { open: number; flagged: Array<{ name: string }> }
    expect(parsed.open).toBe(1) // not 2 -- one duplicated spawn edge, one real open agent
    expect(parsed.flagged.filter((f) => f.name === 'dup-worker')).toHaveLength(1)
  })

  it('GREEN: refuses ambiguous read without --session when multiple journals exist, naming the ambiguity with exit 3', () => {
    const dir = mkRoot('scan-read-ambiguous')
    const older = join(dir, 'asked-for.jsonl')
    const newer = join(dir, 'other-session.jsonl')
    writeFileSync(
      older,
      JSON.stringify({ t: 'spawn', parentName: '(main-loop)', childName: 'asked-worker', name: 'asked-worker', at: new Date(Date.now() - 45 * 60_000).toISOString() }) + '\n'
    )
    writeFileSync(
      newer,
      JSON.stringify({ t: 'spawn', parentName: '(main-loop)', childName: 'other-worker', name: 'other-worker', at: new Date(Date.now() - 45 * 60_000).toISOString() }) + '\n'
    )
    const newerMtime = new Date(Date.now() - 60_000)
    const olderMtime = new Date(Date.now() - 120_000)
    utimesSync(older, olderMtime, olderMtime)
    utimesSync(newer, newerMtime, newerMtime)

    const r = runNoInput(SCAN, ['--quiet-min', '20'], { ...process.env, WT_OUTBOUND_GUARD_DIR: dir })

    expect(r.code).toBe(3)
    expect(r.stderr).toContain('Refusing ambiguous read')
    expect(r.stderr).toContain('found 2 journals')
    expect(r.stderr).toContain('re-run with --session <id>')
    expect(r.stdout).toBe('')
  })

  it('Healthy, unaffected: exactly one journal still proceeds silently with no --session', () => {
    const dir = mkRoot('scan-read-single-journal')
    writeFileSync(
      join(dir, 'only.jsonl'),
      JSON.stringify({ t: 'spawn', parentName: '(main-loop)', childName: 'only-worker', name: 'only-worker', at: new Date(Date.now() - 45 * 60_000).toISOString() }) + '\n'
    )

    const r = runNoInput(SCAN, ['--quiet-min', '20'], { ...process.env, WT_OUTBOUND_GUARD_DIR: dir })

    expect(r.code).toBe(1)
    expect(r.stderr).toBe('')
    expect(r.stdout).toContain('only-worker')
  })
})

// --------------------------------------------------------------------------
// A stop closes one completed turn, not the agent's whole lifetime. A later
// outbound record or transcript write reopens the arc; a final later stop closes it again.
// --------------------------------------------------------------------------
describe('wt-spawn-registry-scan.mjs — relaunches after a recorded stop', () => {
  const CWD = '/fake/project/for/relaunch-scan'
  const SESSION = 'sess-relaunch'
  const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString()

  it('RED: reports an agent whose frozen transcript proves it restarted after its first stop', () => {
    const { env, dir } = transcriptEnv('relaunch-frozen', { sessionId: SESSION, cwd: CWD, name: 'relaunch-frozen', transcriptAgeMin: 30 })
    writeFileSync(
      join(dir, `${SESSION}.jsonl`),
      [
        JSON.stringify({ t: 'spawn', parentName: '(main-loop)', childName: 'relaunch-frozen', name: 'relaunch-frozen', at: minutesAgo(90) }),
        JSON.stringify({ t: 'stop', name: 'relaunch-frozen', at: minutesAgo(60) }),
      ].join('\n') + '\n'
    )

    const r = runNoInput(SCAN, ['--session', SESSION, '--cwd', CWD, '--json'], env)
    expect(r.code, `expected relaunched frozen agent to be reported; stdout: ${r.stdout}`).toBe(1)
    const parsed = JSON.parse(r.stdout) as { flagged: Array<{ name: string }> }
    expect(parsed.flagged.map((f) => f.name)).toContain('relaunch-frozen')
  })

  it('GREEN: never reports an agent with a stop and no later sign of life', () => {
    const { env, dir } = transcriptEnv('relaunch-finished', { sessionId: SESSION, cwd: CWD, name: 'relaunch-finished', transcriptAgeMin: null })
    writeFileSync(
      join(dir, `${SESSION}.jsonl`),
      [
        JSON.stringify({ t: 'spawn', parentName: '(main-loop)', childName: 'relaunch-finished', name: 'relaunch-finished', at: minutesAgo(90) }),
        JSON.stringify({ t: 'stop', name: 'relaunch-finished', at: minutesAgo(60) }),
      ].join('\n') + '\n'
    )

    const r = runNoInput(SCAN, ['--session', SESSION, '--cwd', CWD, '--json'], env)
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout).flagged).toHaveLength(0)
  })

  it('GREEN: never reports a relaunched agent whose transcript is still moving', () => {
    const { env, dir } = transcriptEnv('relaunch-alive', { sessionId: SESSION, cwd: CWD, name: 'relaunch-alive', transcriptAgeMin: 1 })
    writeFileSync(
      join(dir, `${SESSION}.jsonl`),
      [
        JSON.stringify({ t: 'spawn', parentName: '(main-loop)', childName: 'relaunch-alive', name: 'relaunch-alive', at: minutesAgo(90) }),
        JSON.stringify({ t: 'stop', name: 'relaunch-alive', at: minutesAgo(60) }),
      ].join('\n') + '\n'
    )

    const r = runNoInput(SCAN, ['--session', SESSION, '--cwd', CWD, '--json'], env)
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout).flagged).toHaveLength(0)
  })

  it('never reports an agent whose final stop follows several relaunch cycles', () => {
    const { env, dir } = transcriptEnv('relaunch-final-stop', { sessionId: SESSION, cwd: CWD, name: 'relaunch-final-stop', transcriptAgeMin: 30 })
    writeFileSync(
      join(dir, `${SESSION}.jsonl`),
      [
        JSON.stringify({ t: 'spawn', parentName: '(main-loop)', childName: 'relaunch-final-stop', name: 'relaunch-final-stop', at: minutesAgo(90) }),
        JSON.stringify({ t: 'out', name: 'relaunch-final-stop', at: minutesAgo(85) }),
        JSON.stringify({ t: 'stop', name: 'relaunch-final-stop', at: minutesAgo(80) }),
        JSON.stringify({ t: 'out', name: 'relaunch-final-stop', at: minutesAgo(70) }),
        JSON.stringify({ t: 'stop', name: 'relaunch-final-stop', at: minutesAgo(65) }),
        JSON.stringify({ t: 'out', name: 'relaunch-final-stop', at: minutesAgo(50) }),
        JSON.stringify({ t: 'stop', name: 'relaunch-final-stop', at: minutesAgo(20) }),
      ].join('\n') + '\n'
    )

    const r = runNoInput(SCAN, ['--session', SESSION, '--cwd', CWD, '--json'], env)
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout).flagged).toHaveLength(0)
  })

  it('keeps a relaunched agent open but unflagged while its last outbound is under quiet-min', () => {
    const { env, dir } = transcriptEnv('relaunch-under-quiet', { sessionId: SESSION, cwd: CWD, name: 'relaunch-under-quiet', transcriptAgeMin: 15 })
    writeFileSync(
      join(dir, `${SESSION}.jsonl`),
      [
        JSON.stringify({ t: 'spawn', parentName: '(main-loop)', childName: 'relaunch-under-quiet', name: 'relaunch-under-quiet', at: minutesAgo(90) }),
        JSON.stringify({ t: 'stop', name: 'relaunch-under-quiet', at: minutesAgo(30) }),
        JSON.stringify({ t: 'out', name: 'relaunch-under-quiet', at: minutesAgo(2) }),
      ].join('\n') + '\n'
    )

    const r = runNoInput(SCAN, ['--session', SESSION, '--cwd', CWD, '--quiet-min', '20', '--json'], env)
    expect(r.code).toBe(0)
    const parsed = JSON.parse(r.stdout) as { open: number; flagged: unknown[] }
    expect(parsed.open).toBe(1)
    expect(parsed.flagged).toHaveLength(0)
  })
})

// --------------------------------------------------------------------------
// wt-spawn-registry-scan.mjs — WAITING-FOR (read side): closure criterion 1 (identifiable from
// the registry alone) and criterion 2 (a resumed agent no longer appears waiting).
// --------------------------------------------------------------------------
describe('wt-spawn-registry-scan.mjs — WAITING-FOR surfaces on flagged/confirmedAlive entries, and clears on resume', () => {
  const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString()

  it('declared waits survive a clean stop independently of the open set and appear on heartbeat', () => {
    const { env, dir } = guardEnv('waiting-stopped')
    const at = minutesAgo(2)
    writeFileSync(join(dir, 'sess.jsonl'), [
      { t: 'spawn', child: 'auser1234567', childName: 'worker', name: 'worker', at: minutesAgo(3) },
      { t: 'out', agentId: 'auser1234567', name: 'worker', at },
      { t: 'waiting', agentId: 'auser1234567', name: 'worker', artifact: 'build', path: '/tmp/claude-1000/example/result', at },
      { t: 'stop', agentId: 'auser1234567', name: 'worker', at: minutesAgo(1) },
    ].map((record) => JSON.stringify(record)).join('\n') + '\n')
    const scan = runNoInput(SCAN, ['--session', 'sess', '--json'], env)
    const parsed = JSON.parse(scan.stdout) as { open: number; waiting: Array<{ agentId: string; artifact: string }> }
    expect(parsed.open).toBe(0)
    expect(parsed.waiting).toMatchObject([{ agentId: 'auser1234567', artifact: 'build' }])
    const heartbeat = run(HEARTBEAT_HOOK, { hook_event_name: 'Stop', session_id: 'sess', cwd: '/home/user/project' }, env)
    expect(JSON.parse(heartbeat.stdout)).toMatchObject({ systemMessage: expect.stringContaining('waiting for: build') })
  })

  it('heartbeat lists only unresolved waits declared in the last 24 hours; the scan keeps all of them', () => {
    const { env, dir } = guardEnv('waiting-old')
    const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString()
    writeFileSync(join(dir, 'sess.jsonl'), [
      { t: 'waiting', agentId: 'aold12345678', name: 'old', artifact: 'stale-artifact', path: '/tmp/claude-1000/old', at: hoursAgo(25) },
      { t: 'waiting', agentId: 'anew12345678', name: 'new', artifact: 'fresh-artifact', path: '/tmp/claude-1000/new', at: hoursAgo(1) },
    ].map((record) => JSON.stringify(record)).join('\n') + '\n')
    const scan = JSON.parse(runNoInput(SCAN, ['--session', 'sess', '--json'], env).stdout) as { waiting: Array<{ agentId: string }> }
    expect(scan.waiting.map((w) => w.agentId).sort()).toEqual(['anew12345678', 'aold12345678'])
    const heartbeat = run(HEARTBEAT_HOOK, { hook_event_name: 'Stop', session_id: 'sess', cwd: '/home/user/project' }, env)
    const message = (JSON.parse(heartbeat.stdout) as { systemMessage?: string }).systemMessage ?? ''
    expect(message).toContain('fresh-artifact')
    expect(message).not.toContain('stale-artifact')
  })

  it('CLOSURE CRITERION 1: a flagged (open+silent) agent with a waiting declaration carries waitingFor, identifiable with no correlation', () => {
    const dir = mkRoot('waiting-flagged')
    const spawnAt = minutesAgo(45)
    const waitAt = minutesAgo(44) // declared shortly after spawn, still the LATEST out/waiting pair
    writeFileSync(
      join(dir, 'sess.jsonl'),
      [
        JSON.stringify({ t: 'spawn', parentName: '(main-loop)', childName: 'awaiter', name: 'awaiter', at: spawnAt }),
        JSON.stringify({ t: 'out', agentId: 'a1', name: 'awaiter', tool: 'SendMessage', at: waitAt }),
        JSON.stringify({ t: 'waiting', agentId: 'a1', name: 'awaiter', artifact: 'run wf_xyz', path: '/tmp/wf_xyz.json', at: waitAt }),
      ].join('\n') + '\n'
    )
    const r = runNoInput(SCAN, ['--quiet-min', '20', '--json'], { ...process.env, WT_OUTBOUND_GUARD_DIR: dir })
    expect(r.code).toBe(1)
    const parsed = JSON.parse(r.stdout) as { flagged: Array<{ name: string; waitingFor: { artifact: string; path: string } | null }> }
    const entry = parsed.flagged.find((f) => f.name === 'awaiter')
    expect(entry, `no flagged entry in ${JSON.stringify(parsed)}`).toBeTruthy()
    expect(entry!.waitingFor).toEqual({ artifact: 'run wf_xyz', path: '/tmp/wf_xyz.json' })
  })

  it('an open+silent agent that NEVER declared a wait carries waitingFor: null', () => {
    const dir = mkRoot('waiting-null')
    writeFileSync(
      join(dir, 'sess.jsonl'),
      JSON.stringify({ t: 'spawn', parentName: '(main-loop)', childName: 'plain-worker', name: 'plain-worker', at: minutesAgo(45) }) + '\n'
    )
    const r = runNoInput(SCAN, ['--quiet-min', '20', '--json'], { ...process.env, WT_OUTBOUND_GUARD_DIR: dir })
    const parsed = JSON.parse(r.stdout) as { flagged: Array<{ name: string; waitingFor: unknown }> }
    expect(parsed.flagged.find((f) => f.name === 'plain-worker')!.waitingFor).toBeNull()
  })

  // CLOSURE CRITERION 2, THE ONE THAT MATTERS AS MUCH AS #1: a resumed agent must NOT still
  // read as waiting. Modeled here by a LATER plain 'out' (no WAITING-FOR line) after the
  // declaration -- the agent spoke again, so the earlier wait no longer describes it. FAILS
  // BEFORE THE FIX if waitingFor were computed by mere EXISTENCE of a 'waiting' record instead
  // of latest-timestamp-wins.
  it('CLOSURE CRITERION 2: a later plain message (no WAITING-FOR line) ERASES the waiting state', () => {
    const dir = mkRoot('waiting-erased')
    writeFileSync(
      join(dir, 'sess.jsonl'),
      [
        JSON.stringify({ t: 'spawn', parentName: '(main-loop)', childName: 'resumed-worker', name: 'resumed-worker', at: minutesAgo(45) }),
        JSON.stringify({ t: 'out', agentId: 'a2', name: 'resumed-worker', tool: 'SendMessage', at: minutesAgo(44) }),
        JSON.stringify({ t: 'waiting', agentId: 'a2', name: 'resumed-worker', artifact: 'run wf_old', path: '/tmp/wf_old.json', at: minutesAgo(44) }),
        // resumed: a later message, no WAITING-FOR line -- but still recent enough to stay under
        // the quiet-min threshold so it does not accidentally get filtered out by staleness.
        JSON.stringify({ t: 'out', agentId: 'a2', name: 'resumed-worker', tool: 'SendMessage', at: minutesAgo(1) }),
      ].join('\n') + '\n'
    )
    const r = runNoInput(SCAN, ['--quiet-min', '20', '--json'], { ...process.env, WT_OUTBOUND_GUARD_DIR: dir })
    const parsed = JSON.parse(r.stdout) as { open: number; flagged: unknown[] }
    // it spoke 1 min ago -- under the 20 min quiet-min threshold, so it is open but NOT flagged;
    // read the RAW open state instead via a 0-threshold pass to inspect waitingFor directly.
    const r0 = runNoInput(SCAN, ['--quiet-min', '0', '--stale-transcript-min', '999', '--json'], { ...process.env, WT_OUTBOUND_GUARD_DIR: dir })
    const parsed0 = JSON.parse(r0.stdout) as { flagged: Array<{ name: string; waitingFor: unknown }>; confirmedAlive: Array<{ name: string; waitingFor: unknown }> }
    const all = [...parsed0.flagged, ...parsed0.confirmedAlive]
    const entry = all.find((f) => f.name === 'resumed-worker')
    expect(entry, `resumed-worker not found in ${JSON.stringify(parsed0)}`).toBeTruthy()
    expect(entry!.waitingFor).toBeNull()
    expect(parsed.flagged).toEqual([]) // sanity: confirms it was never flagged in this fixture either
  })

  // TEST-LOCK for the cross-family review finding (opencode gpt-5.6-terra, card
  // #1828634670422557855): a pure timestamp comparison for erasure ties toward "still waiting"
  // when two DISTINCT real events share the same millisecond-resolution `at` — which can and does
  // happen (two sequential SendMessage calls hook-processed back to back). File order IS
  // chronological order for records sharing a name (same fix shape as the guard hook's own
  // arc-slicing-by-position comment), so resolution must follow FILE ORDER, not the `at` value.
  // FAILS BEFORE THE FIX (a `w.at < lastOutboundAt` timestamp comparison ties toward waiting).
  it('TEST-LOCK: same-millisecond tie resolves by FILE ORDER, not by the (identical) timestamp value', () => {
    const dir = mkRoot('waiting-tie-order')
    const T = minutesAgo(44) // identical `at` on both the 'waiting' and the later 'out'
    writeFileSync(
      join(dir, 'sess.jsonl'),
      [
        JSON.stringify({ t: 'spawn', parentName: '(main-loop)', childName: 'tie-worker', name: 'tie-worker', at: minutesAgo(45) }),
        // waiting declared FIRST in file order...
        JSON.stringify({ t: 'out', agentId: 'a5', name: 'tie-worker', tool: 'SendMessage', at: T }),
        JSON.stringify({ t: 'waiting', agentId: 'a5', name: 'tie-worker', artifact: 'old wait', path: '/tmp/old.log', at: T }),
        // ...then a LATER real call (a genuine resume, no WAITING-FOR line) that happens to land
        // on the SAME millisecond `at` value as the declaration above.
        JSON.stringify({ t: 'out', agentId: 'a5', name: 'tie-worker', tool: 'SendMessage', at: T }),
      ].join('\n') + '\n'
    )
    const r = runNoInput(SCAN, ['--quiet-min', '0', '--stale-transcript-min', '999', '--json'], { ...process.env, WT_OUTBOUND_GUARD_DIR: dir })
    const parsed = JSON.parse(r.stdout) as { flagged: Array<{ name: string; waitingFor: unknown }>; confirmedAlive: Array<{ name: string; waitingFor: unknown }> }
    const entry = [...parsed.flagged, ...parsed.confirmedAlive].find((f) => f.name === 'tie-worker')
    expect(entry, `tie-worker not found: ${JSON.stringify(parsed)}`).toBeTruthy()
    expect(entry!.waitingFor).toBeNull() // the LATER (by file order) plain message must win the tie

    // Symmetric case: waiting declared LAST in file order -> must still read as waiting, even
    // though its `at` is identical to the earlier plain message.
    const dir2 = mkRoot('waiting-tie-order-2')
    writeFileSync(
      join(dir2, 'sess.jsonl'),
      [
        JSON.stringify({ t: 'spawn', parentName: '(main-loop)', childName: 'tie-worker-2', name: 'tie-worker-2', at: minutesAgo(45) }),
        JSON.stringify({ t: 'out', agentId: 'a6', name: 'tie-worker-2', tool: 'SendMessage', at: T }),
        JSON.stringify({ t: 'out', agentId: 'a6', name: 'tie-worker-2', tool: 'SendMessage', at: T }),
        JSON.stringify({ t: 'waiting', agentId: 'a6', name: 'tie-worker-2', artifact: 'new wait', path: '/tmp/new.log', at: T }),
      ].join('\n') + '\n'
    )
    const r2 = runNoInput(SCAN, ['--quiet-min', '0', '--stale-transcript-min', '999', '--json'], { ...process.env, WT_OUTBOUND_GUARD_DIR: dir2 })
    const parsed2 = JSON.parse(r2.stdout) as { flagged: Array<{ name: string; waitingFor: { artifact: string; path: string } | null }>; confirmedAlive: Array<{ name: string; waitingFor: { artifact: string; path: string } | null }> }
    const entry2 = [...parsed2.flagged, ...parsed2.confirmedAlive].find((f) => f.name === 'tie-worker-2')
    expect(entry2, `tie-worker-2 not found: ${JSON.stringify(parsed2)}`).toBeTruthy()
    expect(entry2!.waitingFor).toEqual({ artifact: 'new wait', path: '/tmp/new.log' })
  })

  it('waitingFor also surfaces on a CONFIRMED-ALIVE entry (silent by message but transcript growing)', () => {
    const { env, dir } = transcriptEnv('waiting-alive', { sessionId: 'sess-wa', cwd: '/fake/waiting-alive', name: 'busy-awaiter', transcriptAgeMin: 1 })
    writeFileSync(
      join(dir, 'sess-wa.jsonl'),
      [
        JSON.stringify({ t: 'spawn', parentName: '(main-loop)', childName: 'busy-awaiter', name: 'busy-awaiter', at: minutesAgo(45) }),
        JSON.stringify({ t: 'out', agentId: 'a3', name: 'busy-awaiter', tool: 'SendMessage', at: minutesAgo(44) }),
        JSON.stringify({ t: 'waiting', agentId: 'a3', name: 'busy-awaiter', artifact: 'delegated run', path: '/tmp/delegated.log', at: minutesAgo(44) }),
      ].join('\n') + '\n'
    )
    const r = runNoInput(SCAN, ['--session', 'sess-wa', '--cwd', '/fake/waiting-alive', '--json'], env)
    const parsed = JSON.parse(r.stdout) as { confirmedAlive: Array<{ name: string; waitingFor: { artifact: string; path: string } | null }> }
    const entry = parsed.confirmedAlive.find((f) => f.name === 'busy-awaiter')
    expect(entry, `busy-awaiter not in confirmedAlive: ${JSON.stringify(parsed)}`).toBeTruthy()
    expect(entry!.waitingFor).toEqual({ artifact: 'delegated run', path: '/tmp/delegated.log' })
  })

  it('uses the existing raw agentId fallback for waitingFor when the waiting record name differs from the spawn name', () => {
    const dir = mkRoot('waiting-rawid-fallback')
    writeFileSync(
      join(dir, 'sess.jsonl'),
      [
        JSON.stringify({ t: 'spawn', parentName: '(main-loop)', child: 'raw-123', childName: 'X', name: 'X', at: minutesAgo(45) }),
        JSON.stringify({ t: 'out', agentId: 'raw-123', name: 'general-purpose', tool: 'SendMessage', at: minutesAgo(44) }),
        JSON.stringify({ t: 'waiting', agentId: 'raw-123', name: 'general-purpose', artifact: 'raw wait', path: '/tmp/raw.wait', at: minutesAgo(44) }),
      ].join('\n') + '\n'
    )
    const r = runNoInput(SCAN, ['--quiet-min', '20', '--json'], { ...process.env, WT_OUTBOUND_GUARD_DIR: dir })
    const parsed = JSON.parse(r.stdout) as { flagged: Array<{ name: string; waitingFor: { artifact: string; path: string } | null }> }
    expect(parsed.flagged.find((f) => f.name === 'X')?.waitingFor).toEqual({ artifact: 'raw wait', path: '/tmp/raw.wait' })
  })

  it('resets waitingFor on a later spawn that reuses the same name but declares no wait', () => {
    const dir = mkRoot('waiting-reset-on-respawn')
    writeFileSync(
      join(dir, 'sess.jsonl'),
      [
        JSON.stringify({ t: 'spawn', parentName: '(main-loop)', child: 'raw-1', childName: 'worker', name: 'worker', at: minutesAgo(90) }),
        JSON.stringify({ t: 'out', agentId: 'raw-1', name: 'worker', tool: 'SendMessage', at: minutesAgo(89) }),
        JSON.stringify({ t: 'waiting', agentId: 'raw-1', name: 'worker', artifact: 'old wait', path: '/tmp/old.wait', at: minutesAgo(89) }),
        JSON.stringify({ t: 'ack', name: 'worker', at: minutesAgo(88) }),
        JSON.stringify({ t: 'spawn', parentName: '(main-loop)', child: 'raw-2', childName: 'worker', name: 'worker', at: minutesAgo(45) }),
      ].join('\n') + '\n'
    )
    const r = runNoInput(SCAN, ['--quiet-min', '20', '--json'], { ...process.env, WT_OUTBOUND_GUARD_DIR: dir })
    const parsed = JSON.parse(r.stdout) as { flagged: Array<{ name: string; waitingFor: unknown }> }
    expect(parsed.flagged.find((f) => f.name === 'worker')?.waitingFor).toBeNull()
  })

  it('human-text mode prints "waiting for: <artifact> @ <path>" under a flagged entry', () => {
    const dir = mkRoot('waiting-text')
    writeFileSync(
      join(dir, 'sess.jsonl'),
      [
        JSON.stringify({ t: 'spawn', parentName: '(main-loop)', childName: 'text-awaiter', name: 'text-awaiter', at: minutesAgo(45) }),
        JSON.stringify({ t: 'out', agentId: 'a4', name: 'text-awaiter', tool: 'SendMessage', at: minutesAgo(44) }),
        JSON.stringify({ t: 'waiting', agentId: 'a4', name: 'text-awaiter', artifact: 'nightly build', path: '/var/log/build.log', at: minutesAgo(44) }),
      ].join('\n') + '\n'
    )
    const r = runNoInput(SCAN, ['--quiet-min', '20'], { ...process.env, WT_OUTBOUND_GUARD_DIR: dir })
    expect(r.code).toBe(1)
    expect(r.stdout).toContain('waiting for: nightly build @ /var/log/build.log')
  })
})

// --------------------------------------------------------------------------
// wt-spawn-registry-scan.mjs --ack — a human verdict scoped to ONE spawn, never a name forever.
// Each fixture below is built with explicit, ORDERED, past timestamps (spawn, then ack, then
// re-spawn) rather than by calling `--ack` mid-fixture: an ack written "now" is newer than any
// past-dated spawn, so building the fixture that way silently tests the opposite of what it looks
// like. `acked.at > spawn.at` is the whole scoping rule, so timestamps must be clearly separated.
// --------------------------------------------------------------------------
describe('wt-spawn-registry-scan.mjs --ack — records a verdict scoped to one spawn, not a name', () => {
  const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString()

  it('BASELINE: an open, silent entry with no ack is reported (exit 1) -- without this, nothing else proves anything', () => {
    const dir = mkRoot('ack-baseline')
    writeFileSync(
      join(dir, 'sess.jsonl'),
      JSON.stringify({ t: 'spawn', parentName: '(main-loop)', childName: 'baseline-worker', name: 'baseline-worker', at: minutesAgo(45) }) + '\n'
    )
    const r = runNoInput(SCAN, ['--quiet-min', '20'], { ...process.env, WT_OUTBOUND_GUARD_DIR: dir })
    expect(r.code).toBe(1)
    expect(r.stdout).toContain('baseline-worker')
  })

  it('after an ack (ack.at after spawn.at), the same entry is NOT reported (exit 0)', () => {
    const dir = mkRoot('ack-suppress')
    writeFileSync(
      join(dir, 'sess.jsonl'),
      [
        JSON.stringify({ t: 'spawn', parentName: '(main-loop)', childName: 'acked-worker', name: 'acked-worker', at: minutesAgo(45) }),
        JSON.stringify({ t: 'ack', name: 'acked-worker', at: minutesAgo(40) }),
      ].join('\n') + '\n'
    )
    const r = runNoInput(SCAN, ['--quiet-min', '20', '--json'], { ...process.env, WT_OUTBOUND_GUARD_DIR: dir })
    expect(r.code).toBe(0)
    const parsed = JSON.parse(r.stdout) as { open: number; flagged: unknown[] }
    expect(parsed.open).toBe(0)
    expect(parsed.flagged).toHaveLength(0)
  })

  // FAILS BEFORE THE FIX: a first-wins dedup-by-name would drop this later spawn record entirely,
  // so an acked name would stay suppressed FOREVER -- a real agent relaunched under a reused name
  // would never be reported again. This is the exact bug the first implementation had.
  it('a LATER spawn of the same name IS reported again after an earlier ack settles the first one', () => {
    const dir = mkRoot('ack-relaunch')
    writeFileSync(
      join(dir, 'sess.jsonl'),
      [
        JSON.stringify({ t: 'spawn', parentName: '(main-loop)', childName: 'relaunched-worker', name: 'relaunched-worker', at: minutesAgo(45) }),
        JSON.stringify({ t: 'ack', name: 'relaunched-worker', at: minutesAgo(40) }),
        JSON.stringify({ t: 'spawn', parentName: '(main-loop)', childName: 'relaunched-worker', name: 'relaunched-worker', at: minutesAgo(30) }),
      ].join('\n') + '\n'
    )
    const r = runNoInput(SCAN, ['--quiet-min', '20', '--json'], { ...process.env, WT_OUTBOUND_GUARD_DIR: dir })
    expect(r.code, `expected the relaunch to be reported; stdout: ${r.stdout}`).toBe(1)
    const parsed = JSON.parse(r.stdout) as { open: number; flagged: Array<{ name: string }> }
    expect(parsed.open).toBe(1)
    expect(parsed.flagged.filter((f) => f.name === 'relaunched-worker')).toHaveLength(1)
  })

  // Behaviour 3 (above) and behaviour 4 (the plain duplicate-registration test earlier in this
  // file) pull in OPPOSITE directions on the same dedupeSpawnsByChild logic: one must treat a
  // later same-name spawn as a NEW fact, the other must treat a near-simultaneous same-name spawn
  // as the SAME fact twice. This fixture combines them -- the post-ack relaunch, duplicate-fired a
  // few ms apart (well inside SPAWN_DEDUP_WINDOW_MS), as a hook registered at both plugin and
  // project level would produce -- to prove fixing one did not re-break the other.
  it('a duplicate-fired relaunch (post-ack) is still counted ONCE, not twice', () => {
    const dir = mkRoot('ack-relaunch-dup')
    const respawnAt = new Date(Date.now() - 30 * 60_000)
    writeFileSync(
      join(dir, 'sess.jsonl'),
      [
        JSON.stringify({ t: 'spawn', parentName: '(main-loop)', childName: 'dup-relaunch-worker', name: 'dup-relaunch-worker', at: minutesAgo(45) }),
        JSON.stringify({ t: 'ack', name: 'dup-relaunch-worker', at: minutesAgo(40) }),
        JSON.stringify({ t: 'spawn', parentName: '(main-loop)', childName: 'dup-relaunch-worker', name: 'dup-relaunch-worker', at: respawnAt.toISOString() }),
        JSON.stringify({
          t: 'spawn', parentName: '(main-loop)', childName: 'dup-relaunch-worker', name: 'dup-relaunch-worker',
          at: new Date(respawnAt.getTime() + 5).toISOString(), // duplicate fire, same real spawn
        }),
      ].join('\n') + '\n'
    )
    const r = runNoInput(SCAN, ['--quiet-min', '20', '--json'], { ...process.env, WT_OUTBOUND_GUARD_DIR: dir })
    expect(r.code).toBe(1)
    const parsed = JSON.parse(r.stdout) as { open: number; flagged: Array<{ name: string }> }
    expect(parsed.open).toBe(1) // not 2 -- the duplicate fire must not double-count the relaunch
    expect(parsed.flagged.filter((f) => f.name === 'dup-relaunch-worker')).toHaveLength(1)
  })

  it('the --ack CLI mode appends a verdict record without touching prior lines', () => {
    const dir = mkRoot('ack-cli')
    const file = join(dir, 'sess.jsonl')
    writeFileSync(
      file,
      JSON.stringify({ t: 'spawn', parentName: '(main-loop)', childName: 'cli-worker', name: 'cli-worker', at: minutesAgo(45) }) + '\n'
    )
    const r = runNoInput(
      SCAN,
      ['--session', 'sess', '--ack', 'cli-worker', '--reason', 'checked, still running'],
      { ...process.env, WT_OUTBOUND_GUARD_DIR: dir }
    )
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('Acknowledged: cli-worker')
    const lines = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)
    expect(lines).toHaveLength(2)
    expect(lines[0]!.t).toBe('spawn') // original line untouched
    expect(lines[1]).toMatchObject({ t: 'ack', name: 'cli-worker', reason: 'checked, still running' })
  })

  it('the --ack CLI mode reports the journal path it wrote to', () => {
    const dir = mkRoot('ack-cli-journal-path')
    const file = join(dir, 'sess.jsonl')
    writeFileSync(
      file,
      JSON.stringify({ t: 'spawn', parentName: '(main-loop)', childName: 'path-worker', name: 'path-worker', at: minutesAgo(45) }) + '\n'
    )
    const r = runNoInput(
      SCAN,
      ['--session', 'sess', '--ack', 'path-worker'],
      { ...process.env, WT_OUTBOUND_GUARD_DIR: dir }
    )
    expect(r.code).toBe(0)
    expect(r.stdout).toContain(`Acknowledged: path-worker (journal: ${file})`)
  })

  it('refuses ambiguous --ack without --session when multiple journals exist, and appends nothing', () => {
    const dir = mkRoot('ack-ambiguous')
    const first = join(dir, 'sess-a.jsonl')
    const second = join(dir, 'sess-b.jsonl')
    writeFileSync(
      first,
      JSON.stringify({ t: 'spawn', parentName: '(main-loop)', childName: 'worker-a', name: 'worker-a', at: minutesAgo(45) }) + '\n'
    )
    writeFileSync(
      second,
      JSON.stringify({ t: 'spawn', parentName: '(main-loop)', childName: 'worker-b', name: 'worker-b', at: minutesAgo(45) }) + '\n'
    )
    const firstBefore = readFileSync(first)
    const secondBefore = readFileSync(second)

    const r = runNoInput(
      SCAN,
      ['--ack', 'worker-a'],
      { ...process.env, WT_OUTBOUND_GUARD_DIR: dir }
    )

    expect(r.code).toBe(3)
    expect(r.stderr).toContain('Refusing ambiguous --ack')
    expect(r.stderr).toContain('found 2 journals')
    expect(r.stderr).toContain('re-run with --session <id>')
    expect(readFileSync(first).byteLength).toBe(firstBefore.byteLength)
    expect(readFileSync(second).byteLength).toBe(secondBefore.byteLength)
  })
})

// --------------------------------------------------------------------------
// LIVENESS — design objection (Frederic, same morning as the Stop-hook wiring): message-silence
// alone is the wrong model of this system's real dispatch (our own pilots only speak at
// milestones), so a message-silent entry must ALSO show no transcript growth before it is
// actually flagged. Three cases, matching the objection's own closure criterion exactly:
//   ROUGE   : silent by message AND transcript stale/missing -> flagged
//   VERT-1  : silent by message BUT transcript still growing -> NOT flagged (confirmedAlive)
//   VERT-2  : nothing open -> silent (already covered above; not duplicated here)
// --------------------------------------------------------------------------
describe('wt-spawn-registry-scan.mjs — liveness: transcript growth suppresses the false positive', () => {
  const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString()
  const CWD = '/fake/project/for/liveness'
  const SESSION = 'sess-liveness'

  it('ROUGE: silent by message AND no transcript found at all -> still flagged (unknown = ask)', () => {
    const { env, dir } = transcriptEnv('rouge-missing', { sessionId: SESSION, cwd: CWD, name: 'stuck-worker', transcriptAgeMin: null })
    writeFileSync(
      join(dir, `${SESSION}.jsonl`),
      JSON.stringify({ t: 'spawn', parentName: '(main-loop)', childName: 'stuck-worker', name: 'stuck-worker', at: minutesAgo(45) }) + '\n'
    )
    const r = runNoInput(SCAN, ['--session', SESSION, '--cwd', CWD, '--json'], env)
    expect(r.code).toBe(1)
    const parsed = JSON.parse(r.stdout) as { flagged: Array<{ name: string; transcriptFreshMin: number | null }>; confirmedAlive: unknown[] }
    expect(parsed.flagged.map((f) => f.name)).toContain('stuck-worker')
    expect(parsed.flagged[0]!.transcriptFreshMin).toBeNull()
    expect(parsed.confirmedAlive).toHaveLength(0)
  })

  it('ROUGE: silent by message AND transcript itself is STALE (30 min > 5 min default) -> flagged', () => {
    const { env, dir } = transcriptEnv('rouge-stale', { sessionId: SESSION, cwd: CWD, name: 'stuck-worker-2', transcriptAgeMin: 30 })
    writeFileSync(
      join(dir, `${SESSION}.jsonl`),
      JSON.stringify({ t: 'spawn', parentName: '(main-loop)', childName: 'stuck-worker-2', name: 'stuck-worker-2', at: minutesAgo(45) }) + '\n'
    )
    const r = runNoInput(SCAN, ['--session', SESSION, '--cwd', CWD, '--json'], env)
    expect(r.code).toBe(1)
    const parsed = JSON.parse(r.stdout) as { flagged: Array<{ name: string; transcriptFreshMin: number }> }
    expect(parsed.flagged.map((f) => f.name)).toContain('stuck-worker-2')
    expect(parsed.flagged[0]!.transcriptFreshMin).toBeGreaterThanOrEqual(29)
  })

  // THE DISCRIMINATING CASE the objection asked for: this is the nominal, healthy population
  // (an agent reading code / running tests / awaiting a delegated run) that must NOT be blocked.
  it('VERT-1: silent by message BUT transcript grew 1 min ago -> NOT flagged, reported confirmedAlive', () => {
    const { env, dir } = transcriptEnv('vert1-fresh', { sessionId: SESSION, cwd: CWD, name: 'busy-worker', transcriptAgeMin: 1 })
    writeFileSync(
      join(dir, `${SESSION}.jsonl`),
      JSON.stringify({ t: 'spawn', parentName: '(main-loop)', childName: 'busy-worker', name: 'busy-worker', at: minutesAgo(45) }) + '\n'
    )
    const r = runNoInput(SCAN, ['--session', SESSION, '--cwd', CWD, '--json'], env)
    expect(r.code, `expected NOT flagged; stdout: ${r.stdout}`).toBe(0)
    const parsed = JSON.parse(r.stdout) as {
      flagged: unknown[]
      confirmedAlive: Array<{ name: string; transcriptFreshMin: number }>
    }
    expect(parsed.flagged).toHaveLength(0)
    expect(parsed.confirmedAlive).toHaveLength(1)
    expect(parsed.confirmedAlive[0]!.name).toBe('busy-worker')
    expect(parsed.confirmedAlive[0]!.transcriptFreshMin).toBeLessThan(5)
  })

  it('VERT-1 human-text mode names the confirmed-alive agent and says why it is not asked about', () => {
    const { env, dir } = transcriptEnv('vert1-text', { sessionId: SESSION, cwd: CWD, name: 'busy-worker-2', transcriptAgeMin: 1 })
    writeFileSync(
      join(dir, `${SESSION}.jsonl`),
      JSON.stringify({ t: 'spawn', parentName: '(main-loop)', childName: 'busy-worker-2', name: 'busy-worker-2', at: minutesAgo(45) }) + '\n'
    )
    const r = runNoInput(SCAN, ['--session', SESSION, '--cwd', CWD], env)
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('CONFIRMED ALIVE')
    expect(r.stdout).toContain('busy-worker-2')
    expect(r.stdout).toContain('Nothing to ask about')
  })

  it('a MIX of one confirmed-alive and one truly stale agent flags only the stale one', () => {
    const { env, dir } = transcriptEnv('mix', { sessionId: SESSION, cwd: CWD, name: 'alive-one', transcriptAgeMin: 1 })
    // second entry's transcript is missing entirely (never written) -> stays unconfirmed
    writeFileSync(
      join(dir, `${SESSION}.jsonl`),
      [
        JSON.stringify({ t: 'spawn', parentName: '(main-loop)', childName: 'alive-one', name: 'alive-one', at: minutesAgo(45) }),
        JSON.stringify({ t: 'spawn', parentName: '(main-loop)', childName: 'dead-one', name: 'dead-one', at: minutesAgo(45) }),
      ].join('\n') + '\n'
    )
    const r = runNoInput(SCAN, ['--session', SESSION, '--cwd', CWD, '--json'], env)
    expect(r.code).toBe(1) // still exit 1: at least one REAL flag remains
    const parsed = JSON.parse(r.stdout) as {
      flagged: Array<{ name: string }>
      confirmedAlive: Array<{ name: string }>
    }
    expect(parsed.flagged.map((f) => f.name)).toEqual(['dead-one'])
    expect(parsed.confirmedAlive.map((f) => f.name)).toEqual(['alive-one'])
  })

  it('an entry under the message quiet-min threshold never triggers the directory scan at all (no false confirmedAlive)', () => {
    const { env, dir } = transcriptEnv('under-threshold', { sessionId: SESSION, cwd: CWD, name: 'recent-worker', transcriptAgeMin: 1 })
    writeFileSync(
      join(dir, `${SESSION}.jsonl`),
      JSON.stringify({ t: 'spawn', parentName: '(main-loop)', childName: 'recent-worker', name: 'recent-worker', at: minutesAgo(2) }) + '\n'
    )
    const r = runNoInput(SCAN, ['--session', SESSION, '--cwd', CWD, '--json'], env)
    expect(r.code).toBe(0)
    const parsed = JSON.parse(r.stdout) as { flagged: unknown[]; confirmedAlive: unknown[] }
    expect(parsed.flagged).toHaveLength(0)
    expect(parsed.confirmedAlive).toHaveLength(0) // under threshold: never a candidate in the first place
  })
})

// --------------------------------------------------------------------------
// wt-registry-heartbeat-hook.mjs + liveness — the Stop hook must inherit the same fix: a
// message-silent agent with a growing transcript must NOT block the session's stop.
// --------------------------------------------------------------------------
describe('wt-registry-heartbeat-hook.mjs — liveness end-to-end: confirmed-alive agents never block Stop', () => {
  const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString()
  const CWD = '/fake/project/for/heartbeat-liveness'
  const SESSION = 'sess-hb-liveness'

  it('an agent silent by message but with a growing transcript does NOT block the stop', () => {
    const { env, dir } = transcriptEnv('hb-alive', { sessionId: SESSION, cwd: CWD, name: 'hb-busy-worker', transcriptAgeMin: 1 })
    writeFileSync(
      join(dir, `${SESSION}.jsonl`),
      JSON.stringify({ t: 'spawn', parentName: '(main-loop)', childName: 'hb-busy-worker', name: 'hb-busy-worker', at: minutesAgo(45) }) + '\n'
    )
    const r = run(HEARTBEAT_HOOK, { hook_event_name: 'Stop', session_id: SESSION, cwd: CWD, stop_hook_active: false }, env)
    expect(r.code).toBe(0)
    expect(r.stdout).toBe('{}')
  })

  it('an agent silent by message AND with a stale transcript still blocks the stop', () => {
    const { env, dir } = transcriptEnv('hb-stale', { sessionId: SESSION, cwd: CWD, name: 'hb-stuck-worker', transcriptAgeMin: 30 })
    writeFileSync(
      join(dir, `${SESSION}.jsonl`),
      JSON.stringify({ t: 'spawn', parentName: '(main-loop)', childName: 'hb-stuck-worker', name: 'hb-stuck-worker', at: minutesAgo(45) }) + '\n'
    )
    const r = run(HEARTBEAT_HOOK, { hook_event_name: 'Stop', session_id: SESSION, cwd: CWD, stop_hook_active: false }, env)
    const out = JSON.parse(r.stdout) as { decision?: string; reason?: string }
    expect(out.decision).toBe('block')
    expect(out.reason).toContain('hb-stuck-worker')
    expect(out.reason).toContain('transcript has stopped growing')
  })
})

// --------------------------------------------------------------------------
// wt-session-start-registry-hook.mjs — SessionStart: answers the question instead of
// reminding someone to arm a scan. Its SCAN path must resolve to its SIBLING in plugin/bin/
// (the fix this move required: the script previously walked to a `../scripts/` dir that no
// longer exists in the shipped layout).
// --------------------------------------------------------------------------
describe('wt-session-start-registry-hook.mjs — runs the scan at session start', () => {
  it('resolves its sibling scan script correctly after the move (no open agents => coverage line only)', () => {
    const dir = mkRoot('sess-start-clean')
    const r = run(SESSION_START_HOOK, { hook_event_name: 'SessionStart', source: 'startup', session_id: 'sess-start-clean' }, { ...process.env, WT_OUTBOUND_GUARD_DIR: dir })
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('Agent-liveness coverage')
    expect(r.stdout).not.toContain('UNFINISHED AGENT ARCS')
    // The advice command must point at the REAL resolved path of the sibling script, not a
    // stale project-relative guess (`.claude/scripts/spawn-registry-scan.mjs`).
    expect(r.stdout).toContain(`node ${SCAN} --session sess-start-clean --quiet-min 20`)
  })

  it('POSITIVE CONTROL: surfaces UNFINISHED AGENT ARCS when the registry has an open+silent entry', () => {
    const dir = mkRoot('sess-start-open')
    const longAgo = new Date(Date.now() - 45 * 60_000).toISOString()
    writeFileSync(
      join(dir, 'sess.jsonl'),
      JSON.stringify({ t: 'spawn', parentName: '(main-loop)', childName: 'frozen-worker', name: 'frozen-worker', at: longAgo }) + '\n'
    )
    const r = run(SESSION_START_HOOK, { hook_event_name: 'SessionStart', source: 'startup', session_id: 'sess' }, { ...process.env, WT_OUTBOUND_GUARD_DIR: dir })
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('UNFINISHED AGENT ARCS')
    expect(r.stdout).toContain('frozen-worker')
    expect(r.stdout).toContain('Agent-liveness coverage') // both blocks present, not just one
  })

})

describe('wt-session-start-registry-hook.mjs — session selection', () => {
  it('uses the hook payload session_id so a newer OTHER journal does not hijack the session-start scan', () => {
    const dir = mkRoot('sess-start-ambiguous-safe')
    const askedFile = join(dir, 'sess-current.jsonl')
    const otherFile = join(dir, 'sess-other.jsonl')
    writeFileSync(
      askedFile,
      JSON.stringify({ t: 'spawn', parentName: '(main-loop)', childName: 'current-worker', name: 'current-worker', at: new Date().toISOString() }) + '\n'
    )
    writeFileSync(
      otherFile,
      JSON.stringify({ t: 'spawn', parentName: '(main-loop)', childName: 'other-worker', name: 'other-worker', at: new Date(Date.now() - 45 * 60_000).toISOString() }) + '\n'
    )
    const newerMtime = new Date(Date.now() - 60_000)
    const olderMtime = new Date(Date.now() - 120_000)
    utimesSync(askedFile, olderMtime, olderMtime)
    utimesSync(otherFile, newerMtime, newerMtime)

    const r = run(
      SESSION_START_HOOK,
      { hook_event_name: 'SessionStart', source: 'startup', session_id: 'sess-current' },
      { ...process.env, WT_OUTBOUND_GUARD_DIR: dir },
    )

    expect(r.code).toBe(0)
    expect(r.stdout).not.toContain('other-worker')
    expect(r.stdout).not.toContain('UNFINISHED AGENT ARCS')
    expect(r.stdout).toContain('Agent-liveness coverage')
  })

})

describe('wt-session-start-registry-hook.mjs — source and malformed input', () => {
  it('after a compaction drops the standing coverage line and keeps the unfinished-arc defect', () => {
    const clean = mkRoot('sess-compact-clean')
    const quiet = run(SESSION_START_HOOK, { hook_event_name: 'SessionStart', source: 'compact', session_id: 'sess-compact-clean' }, { ...process.env, WT_OUTBOUND_GUARD_DIR: clean })
    expect(quiet.code).toBe(0)
    // The stale-root / duplicate-registration defects depend on the machine running the suite; only they may remain.
    expect(quiet.stdout).not.toContain('Agent-liveness coverage')
    expect(quiet.stdout).not.toContain('UNFINISHED AGENT ARCS')
    const dir = mkRoot('sess-compact-open')
    writeFileSync(
      join(dir, 'sess.jsonl'),
      JSON.stringify({ t: 'spawn', parentName: '(main-loop)', childName: 'frozen-worker', name: 'frozen-worker', at: new Date(Date.now() - 45 * 60_000).toISOString() }) + '\n'
    )
    const r = run(SESSION_START_HOOK, { hook_event_name: 'SessionStart', source: 'compact', session_id: 'sess' }, { ...process.env, WT_OUTBOUND_GUARD_DIR: dir })
    expect(r.stdout).toContain('UNFINISHED AGENT ARCS')
    expect(r.stdout).not.toContain('Agent-liveness coverage')
  })

  it('keeps its startup output unchanged: the same text as a payload with no source', () => {
    const dir = mkRoot('sess-start-unchanged')
    const env = { ...process.env, WT_OUTBOUND_GUARD_DIR: dir }
    const startup = run(SESSION_START_HOOK, { hook_event_name: 'SessionStart', source: 'startup', session_id: 'sess-u' }, env)
    expect(startup.stdout).toContain('Agent-liveness coverage')
    expect(run(SESSION_START_HOOK, { hook_event_name: 'SessionStart', session_id: 'sess-u' }, env).stdout).toBe(startup.stdout)
  })

  it('never fails a session start: malformed stdin exits 0 silently', () => {
    const res = spawnSync(process.execPath, [SESSION_START_HOOK], { input: 'not json', encoding: 'utf8', env: process.env })
    expect(res.status).toBe(0)
  })
})

// --------------------------------------------------------------------------
// wt-registry-heartbeat-hook.mjs — Stop: the periodic invocation the card asked for, without
// anyone arming a loop. Fires on every attempted Stop of the session; a hit BLOCKS so the finding
// reaches something that can act (the session itself), never a log file.
// --------------------------------------------------------------------------
describe('wt-registry-heartbeat-hook.mjs — mid-session silence surfaces on Stop, never on a log file', () => {
  const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString()
  const stopEventPayload = (sessionId: string, stopHookActive = false) => ({
    hook_event_name: 'Stop',
    session_id: sessionId,
    stop_hook_active: stopHookActive,
  })

  it('GREEN: nothing open => stays silent, never blocks', () => {
    const { env } = guardEnv('heartbeat-clean')
    const r = run(HEARTBEAT_HOOK, stopEventPayload('sess-hb-clean'), env)
    expect(r.code).toBe(0)
    expect(r.stdout).toBe('{}')
  })

  it('GREEN: an open agent that spoke recently (under threshold) stays silent', () => {
    const { env, dir } = guardEnv('heartbeat-recent')
    writeFileSync(
      join(dir, 'sess-hb-recent.jsonl'),
      JSON.stringify({ t: 'spawn', parentName: '(main-loop)', childName: 'busy-worker', name: 'busy-worker', at: minutesAgo(2) }) + '\n'
    )
    const r = run(HEARTBEAT_HOOK, stopEventPayload('sess-hb-recent'), env)
    expect(r.code).toBe(0)
    expect(r.stdout).toBe('{}')
  })

  // POSITIVE CONTROL: an agent open and silent past the threshold DOES block the stop, and the
  // reason names it — this is the discriminating case the whole card exists for.
  it('RED->GREEN discriminator: an open+silent agent BLOCKS the stop and names it in the reason', () => {
    const { env, dir } = guardEnv('heartbeat-flagged')
    writeFileSync(
      join(dir, 'sess-hb-flagged.jsonl'),
      JSON.stringify({
        t: 'spawn', parentName: '(main-loop)', childName: 'frozen-worker', name: 'frozen-worker',
        purpose: 'investigate the incident', at: minutesAgo(45),
      }) + '\n'
    )
    const r = run(HEARTBEAT_HOOK, stopEventPayload('sess-hb-flagged'), env)
    expect(r.code).toBe(0) // the block is carried in the JSON decision, not the exit code
    const out = JSON.parse(r.stdout) as { decision?: string; reason?: string }
    expect(out.decision).toBe('block')
    expect(out.reason).toContain('frozen-worker')
    expect(out.reason).toContain('SendMessage')
    expect(out.reason).toContain('--ack')
  })

  it('the remediation command in the block reason includes the explicit session id', () => {
    const { env, dir } = guardEnv('heartbeat-ack-session')
    writeFileSync(
      join(dir, 'sess-hb-ack-session.jsonl'),
      JSON.stringify({ t: 'spawn', parentName: '(main-loop)', childName: 'frozen-worker-ack', name: 'frozen-worker-ack', at: minutesAgo(45) }) + '\n'
    )
    const r = run(HEARTBEAT_HOOK, stopEventPayload('sess-hb-ack-session'), env)
    const out = JSON.parse(r.stdout) as { reason?: string }
    expect(out.reason).toContain(`--session sess-hb-ack-session --ack <name>`)
  })

  // LOOP SAFETY: the harness re-enters this same hook with stop_hook_active:true when the FIRST
  // block is being reprocessed. That re-entry must inform, never block again — otherwise a still-
  // unacked entry would hang the session shut instead of just nudging it once per stop attempt.
  it('LOOP SAFETY: stop_hook_active=true reports the same finding but never blocks again', () => {
    const { env, dir } = guardEnv('heartbeat-reentry')
    writeFileSync(
      join(dir, 'sess-hb-reentry.jsonl'),
      JSON.stringify({ t: 'spawn', parentName: '(main-loop)', childName: 'frozen-worker-2', name: 'frozen-worker-2', at: minutesAgo(45) }) + '\n'
    )
    const r = run(HEARTBEAT_HOOK, stopEventPayload('sess-hb-reentry', true), env)
    const out = JSON.parse(r.stdout) as { decision?: string; systemMessage?: string }
    expect(out.decision).toBeUndefined()
    expect(out.systemMessage).toContain('frozen-worker-2')
  })

  it('an acked entry does not block the stop, exactly like the scan itself', () => {
    const { env, dir } = guardEnv('heartbeat-acked')
    writeFileSync(
      join(dir, 'sess-hb-acked.jsonl'),
      [
        JSON.stringify({ t: 'spawn', parentName: '(main-loop)', childName: 'acked-worker', name: 'acked-worker', at: minutesAgo(45) }),
        JSON.stringify({ t: 'ack', name: 'acked-worker', at: minutesAgo(40) }),
      ].join('\n') + '\n'
    )
    const r = run(HEARTBEAT_HOOK, stopEventPayload('sess-hb-acked'), env)
    expect(r.code).toBe(0)
    expect(r.stdout).toBe('{}')
  })

  it('never throws: malformed stdin emits {} and exits 0', () => {
    const { env } = guardEnv('heartbeat-malformed')
    const res = spawnSync(process.execPath, [HEARTBEAT_HOOK], { input: 'not json', encoding: 'utf8', env })
    expect(res.status).toBe(0)
    expect((res.stdout ?? '').trim()).toBe('{}')
  })

  it('no registry directory yet (fresh machine) => stays silent, never blocks', () => {
    const dir = join(mkRoot('heartbeat-no-registry'), 'nonexistent')
    const r = run(HEARTBEAT_HOOK, stopEventPayload('sess-hb-none'), { ...process.env, WT_OUTBOUND_GUARD_DIR: dir })
    expect(r.code).toBe(0)
    expect(r.stdout).toBe('{}')
  })
})

// --------------------------------------------------------------------------
// Manifest wiring — plugin/.claude-plugin/plugin.json actually registers both hooks, and no
// longer relies on the project-level settings.local.json entries that were removed.
// --------------------------------------------------------------------------
describe('plugin.json registers the outbound-guard + session-start-registry hooks', () => {
  it('PostToolUse carries a SendMessage|Agent|Task group pointing at wt-outbound-guard-hook.mjs', () => {
    const manifest = JSON.parse(readFileSync(PLUGIN_MANIFEST, 'utf8')) as {
      hooks?: Record<string, Array<{ matcher?: string; hooks?: Array<{ command?: string }> }>>
    }
    const group = (manifest.hooks?.['PostToolUse'] ?? []).find((g) =>
      (g.hooks ?? []).some((h) => (h.command ?? '').includes('wt-outbound-guard-hook.mjs'))
    )
    expect(group, 'no PostToolUse group registers wt-outbound-guard-hook.mjs').toBeTruthy()
    // Write is deliberately NOT matched: writing a working file is not reporting, so a Write
    // must neither be recorded as delivery nor cost a hook invocation.
    expect(group!.matcher).toBe('SendMessage|Agent|Task')
  })

  it('SubagentStop is matcher "*" pointing at wt-outbound-guard-hook.mjs', () => {
    const manifest = JSON.parse(readFileSync(PLUGIN_MANIFEST, 'utf8')) as {
      hooks?: Record<string, Array<{ matcher?: string; hooks?: Array<{ command?: string }> }>>
    }
    const groups = manifest.hooks?.['SubagentStop'] ?? []
    expect(groups).toHaveLength(3)
    expect(groups.map((group) => group.matcher)).toEqual(['*', '*', '*'])
    expect(groups.flatMap((group) => group.hooks ?? []).map((hook) => hook.command ?? '').join('\n')).toContain('wt-outbound-guard-hook.mjs')
    expect(groups.flatMap((group) => group.hooks ?? []).map((hook) => hook.command ?? '').join('\n')).toContain('wt-model-fallback-hook.mjs')
    expect(groups.flatMap((group) => group.hooks ?? []).map((hook) => hook.command ?? '').join('\n')).toContain('wt-cancelled-call-relay-guard-hook.mjs')
  })

  it('SessionStart registers the delegation, registry, lane-consent, and session-env dedup hooks', () => {
    const manifest = JSON.parse(readFileSync(PLUGIN_MANIFEST, 'utf8')) as {
      hooks?: Record<string, Array<{ hooks?: Array<{ command?: string }> }>>
    }
    const groups = manifest.hooks?.['SessionStart'] ?? []
    const commands = groups.flatMap((g) => g.hooks ?? []).map((h) => h.command ?? '')
    expect(commands.some((c) => c.includes('wt-delegation-ladder-hook.mjs'))).toBe(true)
    expect(commands.some((c) => c.includes('wt-session-start-registry-hook.mjs'))).toBe(true)
    expect(commands.some((c) => c.includes('wt-lane-consent-check-hook.mjs'))).toBe(true)
    expect(commands.some((c) => c.includes('wt-session-env-dedup-hook.mjs'))).toBe(true)
  })

  it('all three referenced scripts exist in plugin/bin/', () => {
    expect(existsSync(GUARD_HOOK)).toBe(true)
    expect(existsSync(SESSION_START_HOOK)).toBe(true)
    expect(existsSync(SCAN)).toBe(true)
  })

  it('Stop registers wt-registry-heartbeat-hook.mjs alongside wt-stop-hook.mjs (both must fire)', () => {
    const manifest = JSON.parse(readFileSync(PLUGIN_MANIFEST, 'utf8')) as {
      hooks?: Record<string, Array<{ hooks?: Array<{ command?: string }> }>>
    }
    const groups = manifest.hooks?.['Stop'] ?? []
    const commands = groups.flatMap((g) => g.hooks ?? []).map((h) => h.command ?? '')
    expect(commands.some((c) => c.includes('wt-stop-hook.mjs'))).toBe(true)
    expect(commands.some((c) => c.includes('wt-registry-heartbeat-hook.mjs'))).toBe(true)
    expect(existsSync(HEARTBEAT_HOOK)).toBe(true)
  })
})

describe('single-run Workflow membership', () => {
  it.each([undefined, 'stranger'])('one Workflow run does not prove membership for agent id %s', (agentId) => {
    const { transcriptPath } = workflowRunLayout('single-run-membership', 'someoneelse')
    expect(workflowRunDirForTranscript(transcriptPath, undefined, agentId)).toBeNull()
    expect(finalTextIsDeliveredByHarness({ transcript_path: transcriptPath, agent_id: agentId })).toBe(false)
  })

  it.each(['Stop', 'SubagentStop', 'StopFailure'])('one unrelated Workflow run does not silence outbound %s', (event) => {
    const { env } = guardEnv('single-run-stranger')
    const { transcriptPath } = workflowRunLayout('single-run-stranger-layout', 'someoneelse')
    const r = run(GUARD_HOOK, {
      ...stopPayload('agent-stranger', 'sess-single-stranger', 'pilot'),
      hook_event_name: event, transcript_path: transcriptPath,
    }, env)
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('OUTBOUND CHECK')
  })
})

it.each([1768478400000, 1800014400000])('heartbeat retains the 24h equality and one millisecond either side at %s', (now) => {
  setNow(now)
  try {
    const { env, dir } = guardEnv('wait-boundary')
    writeFileSync(join(dir, 'sess.jsonl'), [-1, 0, 1].map((offset) => JSON.stringify({
      t: 'waiting', agentId: `agent-${offset}`, name: `worker-${offset}`, artifact: `boundary-${offset}`,
      path: '/synthetic/result', at: new Date(now - 86400000 + offset).toISOString(),
    })).join('\n') + '\n')
    const result = run(HEARTBEAT_HOOK, { hook_event_name: 'Stop', session_id: 'sess' }, env)
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual({ systemMessage: 'Declared waits, unresolved:\n  - agent-0 — waiting for: boundary-0 @ /synthetic/result\n  - agent-1 — waiting for: boundary-1 @ /synthetic/result' })
  } finally { setNow(1768478400000) }
})
