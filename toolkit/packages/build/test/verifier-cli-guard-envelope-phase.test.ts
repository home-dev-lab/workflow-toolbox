// Private filesystem fixtures lock envelope call-node phase inheritance.
//
// The defect: a batch envelope's call nodes (`agent-<parent>-lane-<key>.meta.json`, written by
// handleEnvelopeBatch in plugin/bin/wt-verifier-cli-guard-hook.mjs) carried no `phaseIndex`, so
// observe rendered them OUTSIDE the phase their parent envelope belonged to. Measured on run
// wf_4f71b7de-374: the envelope node itself carried phaseIndex 1; its three lane children carried
// none at all.
//
// The fix: a call node inherits the SAME phaseIndex as its parent envelope agent, read from the
// workflow journal (wf_<runId>.json) that already carries a `workflow_agent` event per agent with
// its `phaseIndex`. Absent stays absent — no journal, no matching event, or no phaseIndex on the
// event all mean the node gets no `phaseIndex` key at all (never a default or a zero: a wrong
// phase asserts a false grouping, which is worse than a visible absence).
//
// Deliberately NOT routed through the existing SCRIPTED_PHASELESS mechanism —
// that bucket exists for stages phaseless BY DESIGN (a scripted pipeline
// stage with no phase to belong to). An envelope's call nodes DO have a phase: their parent's. See
// the "trap" section of the card brief.

import * as fs from 'node:fs'
import * as crypto from 'node:crypto'
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { moduleSandbox } from './helpers/module-sandbox.js'
vi.mock('node:os', async (original) => ({ ...await original<typeof import('node:os')>(), tmpdir: (await import('../../../test-support/host-volume.mjs')).hostTmpdir, homedir: () => '/fixture/home' }))
vi.mock('node:fs', async (original) => {
  const { lotSevenFiles } = await import('./helpers/lot-seven-files.js')
  return lotSevenFiles(await original<typeof import('node:fs')>())
})

const HOOK = fileURLToPath(new URL('../../../../plugin/bin/wt-verifier-cli-guard-hook.mjs', import.meta.url))
const hostRoot = mkdtempSync(join(tmpdir(), 'envelope-host-'))
afterAll(() => rmSync(hostRoot, { recursive: true, force: true }))
let inputText = '', stdout = ''
let sequence = 0
const os = { homedir: () => hostRoot, tmpdir: () => hostRoot }
class Clock extends Date {
  constructor(value: string | number = 1_797_120_000_000) { super(value) }
  static now() { return 1_797_120_000_000 }
}
function hook(entry = false, env = { WT_VERIFIER_MARKER_DIR: hostRoot }) {
  const host = { env, argv: ['node', entry ? HOOK : join(hostRoot, 'not-the-entry')], platform: 'linux', pid: 42,
    cwd: () => hostRoot, stdout: { write: (text: string) => { stdout += text } } }
  return moduleSandbox({ 'node:fs': { ...fs, readFileSync: (file: fs.PathOrFileDescriptor, encoding: BufferEncoding) => file === 0 ? inputText : fs.readFileSync(file, encoding) },
    'node:os': os, 'node:crypto': { ...crypto, randomUUID: fixtureUuid(() => ++sequence) } }, { process: host, Date: Clock }).load(HOOK)
}
type Hook = {
  manifestPathFromOutput: (value: unknown) => string | null
  phaseIndexForAgentInRunDir: (dir: string, agent: string) => number | null
  handlePostToolUse: (input: unknown) => void
  streamFilePathFromCommand: (command: unknown, home?: string) => string | null
}
const { manifestPathFromOutput, phaseIndexForAgentInRunDir, handlePostToolUse, streamFilePathFromCommand } = hook() as unknown as Hook
function executeHook(argv: string[], options: { input: string; encoding: string; env: { WT_VERIFIER_MARKER_DIR: string; CLAUDE_CONFIG_DIR: string } }) {
  expect(argv).toEqual([HOOK])
  expect(options.encoding).toBe('utf8')
  inputText = options.input
  stdout = ''
  hook(true, options.env)
  return { status: 0, stdout }
}

const roots: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})

function mkRoot(tag: string): string {
  const r = mkdtempSync(join(hostRoot, `wt-envelope-phase-${tag}-`))
  roots.push(r)
  return r
}

const SESSION_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
it('preserves phase zero rather than treating it as a missing phase', () => {
  const f = fixture('zero', [{ type: 'workflow_agent', agentId: PARENT_AGENT_ID, phaseIndex: 0 }])
  expect(phaseIndexForAgentInRunDir(f.runDir, PARENT_AGENT_ID)).toBe(0)
})
const RUN_ID = 'wf-run-1234'
const PARENT_AGENT_ID = 'parentagentid1234'

describe('manifestPathFromOutput', () => {
  it('stops the manifest path before an ANSWER suffix', () => {
    expect(manifestPathFromOutput('MANIFEST: /tmp/envelope.manifest.json ANSWER: "answer"\n')).toBe('/tmp/envelope.manifest.json')
  })
})

describe('streamFilePathFromCommand', () => {
  it('preserves replacement metacharacters in the home path', () => {
    const home = "/tmp/before-$`-$&-$'-$$-after"
    const command = 'STREAMFILE="$HOME/stream.jsonl"\nopencode run > "$STREAMFILE"'
    expect(streamFilePathFromCommand(command, home)).toBe(`${home}/stream.jsonl`)
  })

  it('does not read the home directory before validating the command', () => {
    vi.spyOn(os, 'homedir').mockImplementation(() => { throw new Error('homedir unavailable') })
    expect(streamFilePathFromCommand(null)).toBeNull()
    expect(streamFilePathFromCommand('')).toBeNull()
  })
})

/** Builds the on-disk layout `phaseIndexForAgentInRunDir` and `handleEnvelopeBatch` read:
 *    <root>/cfg/projects/<slug>/<SESSION_ID>.jsonl                      (transcript, need not exist)
 *    <root>/cfg/projects/<slug>/<SESSION_ID>/workflows/wf_<RUN_ID>.json (journal — optional)
 *    <root>/cfg/projects/<slug>/<SESSION_ID>/subagents/workflows/<RUN_ID>/ (runDir)
 * `journalWorkflowProgress`, when given, is written verbatim as the journal's `workflowProgress`. */
function fixture(tag: string, journalWorkflowProgress?: unknown[]) {
  const root = mkRoot(tag)
  const cfg = join(root, 'cfg')
  const slugDir = join(cfg, 'projects', `slug-${tag}`)
  const sessionDir = join(slugDir, SESSION_ID)
  const runDir = join(sessionDir, 'subagents', 'workflows', RUN_ID)
  mkdirSync(runDir, { recursive: true })
  const transcriptPath = join(slugDir, `${SESSION_ID}.jsonl`)

  if (journalWorkflowProgress !== undefined) {
    const workflowsDir = join(sessionDir, 'workflows')
    mkdirSync(workflowsDir, { recursive: true })
    writeFileSync(
      join(workflowsDir, `wf_${RUN_ID}.json`),
      JSON.stringify({ runId: RUN_ID, workflowProgress: journalWorkflowProgress }),
    )
  }

  return { root, cfg, sessionDir, runDir, transcriptPath }
}

function pathATranscriptPath(runDir: string): string {
  return join(runDir, `agent-${PARENT_AGENT_ID}.jsonl`)
}

describe('phaseIndexForAgentInRunDir — the journal lookup itself', () => {
  it('reads the parent agent’s phaseIndex from the workflow journal', () => {
    const f = fixture('found', [
      { type: 'workflow_phase', index: 0, title: 'p0' },
      { type: 'workflow_agent', agentId: PARENT_AGENT_ID, phaseIndex: 2, state: 'done' },
    ])
    expect(phaseIndexForAgentInRunDir(f.runDir, PARENT_AGENT_ID)).toBe(2)
  })

  it('returns null — never 0 or a default — when no journal exists on disk', () => {
    const f = fixture('no-journal') // no journalWorkflowProgress arg ⇒ no wf_*.json written
    expect(phaseIndexForAgentInRunDir(f.runDir, PARENT_AGENT_ID)).toBeNull()
  })

  it('returns null when the journal exists but names no matching workflow_agent event', () => {
    const f = fixture('no-match', [
      { type: 'workflow_agent', agentId: 'someone-else', phaseIndex: 5, state: 'done' },
    ])
    expect(phaseIndexForAgentInRunDir(f.runDir, PARENT_AGENT_ID)).toBeNull()
  })

  it('returns null when the matching event carries no phaseIndex at all', () => {
    const f = fixture('no-phase-field', [{ type: 'workflow_agent', agentId: PARENT_AGENT_ID, state: 'done' }])
    expect(phaseIndexForAgentInRunDir(f.runDir, PARENT_AGENT_ID)).toBeNull()
  })
})

/** Drives the real PostToolUse envelope-batch path end to end and returns the written
 *  `agent-<parent>-lane-*.meta.json` files, parsed. */
function runBatchAndReadLaneMetas(f: ReturnType<typeof fixture>, taskCount = 2) {
  const manifestPath = join(f.root, 'manifest.json')
  const tasks = Array.from({ length: taskCount }, (_, i) => {
    const answerFile = join(f.root, `answer-${i}.txt`)
    writeFileSync(answerFile, `answer ${i}`)
    return { id: `task-${i}`, status: 'answer', prompt: `prompt ${i}`, answerFile, model: 'openai/gpt-5.4', durationMs: 100 + i }
  })
  writeFileSync(manifestPath, JSON.stringify({ tasks }))

  const input = {
    tool_name: 'Bash',
    tool_input: { command: `node plugin/bin/wt-opencode-envelope.mjs --tasks foo.json` },
    tool_response: { stdout: `MANIFEST: ${manifestPath}\n` },
    transcript_path: f.transcriptPath,
    agent_id: PARENT_AGENT_ID,
    agent_type: 'workflow-toolbox:opencode-envelope',
    tool_use_id: 'toolu_fixed_id',
  }

  handlePostToolUse(input)

  const files = readdirSync(f.runDir).filter((n) => n.startsWith(`agent-${PARENT_AGENT_ID}-lane-`) && n.endsWith('.meta.json'))
  expect(files.length).toBe(taskCount) // sanity: the batch itself must still draw one node per task
  return files.map((n) => JSON.parse(readFileSync(join(f.runDir, n), 'utf8')))
}

/** The `laneId` a written meta filename `agent-<laneId>.meta.json` names, so its sibling
 *  transcript `agent-<laneId>.jsonl` can be read too. */
function laneIdFromMetaFilename(name: string): string {
  return name.replace(/^agent-/, '').replace(/\.meta\.json$/, '')
}

/** Both turns (`type: 'user'` then `type: 'assistant'`) of one lane's own transcript, parsed. */
function readLaneTurns(runDir: string, laneId: string): { user: { timestamp: string }; assistant: { timestamp: string } } {
  expect(runDir.startsWith(hostRoot + sep)).toBe(true)
  const lines = readFileSync(join(runDir, `agent-${laneId}.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const user = lines.find((l) => l.type === 'user')
  const assistant = lines.find((l) => l.type === 'assistant')
  return { user, assistant }
}

it('expands the omitted home through the isolated OS adapter', () => {
  expect(streamFilePathFromCommand('STREAMFILE="$HOME/answer.jsonl"\nopencode run > "$STREAMFILE"')).toBe(`${hostRoot}/answer.jsonl`)
})

describe('handleEnvelopeBatch (via handlePostToolUse) — call nodes inherit the parent’s phase', () => {
  it('every call node carries the SAME phaseIndex as the envelope that made it', () => {
    const f = fixture('batch-with-phase', [{ type: 'workflow_agent', agentId: PARENT_AGENT_ID, phaseIndex: 3, state: 'done' }])
    const metas = runBatchAndReadLaneMetas(f)
    for (const meta of metas) expect(meta.phaseIndex).toBe(3)
  })

  it('call nodes carry NO phaseIndex key at all when the parent’s phase cannot be determined', () => {
    const f = fixture('batch-no-phase') // no journal on disk for this run
    const metas = runBatchAndReadLaneMetas(f)
    for (const meta of metas) expect('phaseIndex' in meta).toBe(false)
  })

  it('Path A hook payload shape: a transcript already inside the run dir still writes one lane node per manifest task', () => {
    const f = fixture('batch-patha', [{ type: 'workflow_agent', agentId: PARENT_AGENT_ID, phaseIndex: 3, state: 'done' }])
    const manifestPath = join(f.root, 'manifest.json')
    const tasks = Array.from({ length: 3 }, (_, i) => {
      const answerFile = join(f.root, `patha-answer-${i}.txt`)
      writeFileSync(answerFile, `patha answer ${i}`)
      return { id: `patha-${i}`, status: 'answer', prompt: `patha prompt ${i}`, answerFile, model: 'openai/gpt-5.4', durationMs: 100 + i }
    })
    writeFileSync(manifestPath, JSON.stringify({ tasks }))

    handlePostToolUse({
      tool_name: 'Bash',
      tool_input: { command: 'node plugin/bin/wt-opencode-envelope.mjs --tasks x.json' },
      tool_response: { stdout: `MANIFEST: ${manifestPath}\n` },
      transcript_path: pathATranscriptPath(f.runDir),
      agent_id: PARENT_AGENT_ID,
      agent_type: 'workflow-toolbox:opencode-envelope',
      tool_use_id: 'toolu_patha',
    })

    const files = readdirSync(f.runDir).filter((n) => n.startsWith(`agent-${PARENT_AGENT_ID}-lane-`) && n.endsWith('.meta.json'))
    expect(files.length).toBe(3)
  })
})

describe('lane transcript turn ordering — the ask must be STRICTLY earlier than the answer', () => {
  it('a batch call whose manifest carries a real durationMs: the user turn is strictly earlier than the assistant turn', () => {
    const f = fixture('batch-ordering') // no journal needed — this is about timing, not phase
    // runBatchAndReadLaneMetas's fixture tasks carry durationMs: 100 + i (see helper above) — a
    // real, non-zero value, exactly the shape the manifest writes in practice.
    const manifestPath = join(f.root, 'manifest.json')
    const answerFile = join(f.root, 'answer.txt')
    writeFileSync(answerFile, 'bravo')
    writeFileSync(
      manifestPath,
      JSON.stringify({ tasks: [{ id: 't0', status: 'answer', prompt: 'say bravo', answerFile, durationMs: 4321 }] }),
    )
    const input = {
      tool_name: 'Bash',
      tool_input: { command: 'node plugin/bin/wt-opencode-envelope.mjs --tasks x.json' },
      tool_response: { stdout: `MANIFEST: ${manifestPath}\n` },
      transcript_path: f.transcriptPath,
      agent_id: PARENT_AGENT_ID,
      agent_type: 'workflow-toolbox:opencode-envelope',
      tool_use_id: 'toolu_order',
    }
    handlePostToolUse(input)
    const metaFile = readdirSync(f.runDir).find((n) => n.startsWith(`agent-${PARENT_AGENT_ID}-lane-`) && n.endsWith('.meta.json'))
    expect(metaFile).toBeDefined()
    const laneId = laneIdFromMetaFilename(metaFile as string)
    const { user, assistant } = readLaneTurns(f.runDir, laneId)
    expect(new Date(user.timestamp).getTime()).toBeLessThan(new Date(assistant.timestamp).getTime())
    // The interval is the REAL measured duration the manifest carried, never a guess.
    expect(new Date(assistant.timestamp).getTime() - new Date(user.timestamp).getTime()).toBe(4321)
  })

  it('a call with NO usable durationMs still orders the ask strictly before the answer (minimal, non-fabricated floor)', () => {
    const f = fixture('batch-ordering-no-duration')
    const manifestPath = join(f.root, 'manifest.json')
    const answerFile = join(f.root, 'answer.txt')
    writeFileSync(answerFile, 'bravo')
    // No `durationMs` field on the task at all — the manifest genuinely didn't measure one.
    writeFileSync(manifestPath, JSON.stringify({ tasks: [{ id: 't0', status: 'answer', prompt: 'say bravo', answerFile }] }))
    const input = {
      tool_name: 'Bash',
      tool_input: { command: 'node plugin/bin/wt-opencode-envelope.mjs --tasks x.json' },
      tool_response: { stdout: `MANIFEST: ${manifestPath}\n` },
      transcript_path: f.transcriptPath,
      agent_id: PARENT_AGENT_ID,
      agent_type: 'workflow-toolbox:opencode-envelope',
      tool_use_id: 'toolu_order_2',
    }
    handlePostToolUse(input)
    const metaFile = readdirSync(f.runDir).find((n) => n.startsWith(`agent-${PARENT_AGENT_ID}-lane-`) && n.endsWith('.meta.json'))
    expect(metaFile).toBeDefined()
    const laneId = laneIdFromMetaFilename(metaFile as string)
    const { user, assistant } = readLaneTurns(f.runDir, laneId)
    // Strictly earlier — not merely "not equal": a test that only rejects equality would still
    // pass on a REVERSED pair, which is the exact shape of the bug this locks against.
    expect(new Date(user.timestamp).getTime()).toBeLessThan(new Date(assistant.timestamp).getTime())
  })
})

describe('the single-call (non-batch) path — unaffected, byte for byte', () => {
  it('writes a lane meta.json with no phaseIndex key, exactly as before this change', () => {
    const f = fixture('single-call', [{ type: 'workflow_agent', agentId: PARENT_AGENT_ID, phaseIndex: 7, state: 'done' }])
    // A real external-CLI single call (not the envelope) — matches an EXTERNAL_CLI_SIGNATURES
    // regex, never matchesEnvelopeInvocation, so it takes the OTHER branch of handlePostToolUse.
    const input = {
      tool_name: 'Bash',
      tool_input: { command: 'opencode run --model openai/gpt-5.4 "do the thing"' },
      tool_response: { stdout: 'the model’s answer' },
      transcript_path: f.transcriptPath,
      agent_id: PARENT_AGENT_ID,
      agent_type: 'workflow-toolbox:opencode-verifier',
      tool_use_id: 'toolu_single',
      duration_ms: 42,
    }
    handlePostToolUse(input)
    const files = readdirSync(f.runDir).filter((n) => n.startsWith(`agent-${PARENT_AGENT_ID}-lane`) && n.endsWith('.meta.json'))
    expect(files.length).toBe(1)
    const meta = JSON.parse(readFileSync(join(f.runDir, files[0] as string), 'utf8'))
    // Even though a journal WITH a matching phaseIndex(7) exists on disk, the single-call path
    // never looks it up — its cost profile and output are unchanged by this card.
    expect('phaseIndex' in meta).toBe(false)
  })
})

// Execute the original direct-entry condition and observe the files the entry writes.
describe('direct entry smoke', () => {
  it('the hook entry writes a lane on a well-formed envelope-batch PostToolUse event', () => {
    const f = fixture('smoke', [{ type: 'workflow_agent', agentId: PARENT_AGENT_ID, phaseIndex: 1, state: 'done' }])
    const manifestPath = join(f.root, 'manifest.json')
    const answerFile = join(f.root, 'answer.txt')
    writeFileSync(answerFile, 'ok')
    writeFileSync(manifestPath, JSON.stringify({ tasks: [{ id: 't0', status: 'answer', answerFile }] }))
    const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
    const HOOK = join(REPO_ROOT, 'plugin/bin/wt-verifier-cli-guard-hook.mjs')
    const res = executeHook([HOOK], {
      input: JSON.stringify({
        hook_event_name: 'PostToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'node plugin/bin/wt-opencode-envelope.mjs --tasks x.json' },
        tool_response: { stdout: `MANIFEST: ${manifestPath}\n` },
        transcript_path: f.transcriptPath,
        agent_id: PARENT_AGENT_ID,
        agent_type: 'workflow-toolbox:opencode-envelope',
        tool_use_id: 'toolu_smoke',
      }),
      encoding: 'utf8',
      env: { CLAUDE_CONFIG_DIR: f.cfg, WT_VERIFIER_MARKER_DIR: join(f.root, 'markers') },
    })
    expect(res.status).toBe(0)
    expect(readdirSync(f.runDir).filter(name => name.endsWith('.meta.json'))).toHaveLength(1)
  })
})
import { fixtureUuid } from '../../../test-support/agent-results.js'
