// provenance-gate.test.ts — unit tests for the external-vote provenance gate helpers.
//
// The load-bearing test is the SCANNER DRIFT-LOCK (describe 'scanner e2e'): it generates the
// checker's scanner from the SHIPPED DelegationExpectation, runs it against synthetic
// transcript fixtures, and asserts it (a) classifies a real opencode `run` as cliSeen, a
// self-answer (`opencode providers list` + repo grep) as not, and (b) AGREES with the shipped
// parseTranscriptExternalCalls on the same transcript content — so any divergence between the
// embedded scanner and the canonical signal fails here.

import { afterEach, describe, it, expect } from 'vitest'
import { isolatedMemoryFs } from '../../../test-support/isolated-memory-fs.js'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { runInNewContext } from 'node:vm'
import { privateModule } from '../../../test-support/private-module.mjs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  expectationForAgentType,
  parseTranscriptExternalCalls,
} from '@workflow-toolbox/debugger/external-delegation'
import { FakeRuntime } from '@workflow-toolbox/runtime'
import {
  externalGateExpectation,
  deriveProvenanceNonce,
  parseProvenanceReply,
  buildProvenanceCheckerPrompt,
  buildProvenanceScannerSource,
  runProvenanceChecker,
  PROVENANCE_CHECK_SUFFIX,
} from '../src/provenance-gate.js'

let instant = 1_800_000_000_000
const fs = isolatedMemoryFs()
const { mkdirSync, realpathSync, readdirSync, tmpdir } = fs
const process = { env: {} }
const Date = { now: () => instant }
const directories: string[] = []
// Keep existing oversized describe bodies byte-identical; replace their process/clock boundary here.
// A queued write lands only during the scanner's fake Atomics wait, after its first pass.
let pendingScanner: (() => void) | undefined
let pendingWrite: (() => void) | undefined
let pendingWriteAt = 0
function mkdtempSync(prefix: string): string {
  // The scanner and hook share the same memory filesystem and fixture roots.
  const dir = fs.mkdtempSync(prefix)
  directories.push(dir)
  return dir
}
function writeFileSync(file: string, text: string): void {
  if (pendingScanner && file.endsWith('agent-pos001.jsonl')) {
    pendingWrite = () => { fs.writeFileSync(file, text); fs.utimesSync(file, instant / 1000, instant / 1000) }
    return
  }
  fs.writeFileSync(file, text)
  fs.utimesSync(file, instant / 1000, instant / 1000)
}
afterEach(() => {
  for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
  pendingScanner = undefined
  pendingWrite = undefined
  pendingWriteAt = 0
  instant = 1_800_000_000_000
})

it('advances the scanner clock to the exact missing-label deadline', () => {
  const { root } = makeRunDir('clock-anchor', 'present', 'negative')
  const expectation = externalGateExpectation('workflow-toolbox:opencode-verifier')!
  const before = instant
  expect(runScanner(buildProvenanceScannerSource(expectation, 'clock-anchor', ['vote']), root, {
    WT_PROVENANCE_POLL_DEADLINE_MS: '600', WT_PROVENANCE_POLL_INTERVAL_MS: '100',
  })).toEqual({ anchored: true, results: [{ label: 'vote', cliSeen: null }] })
  expect(instant - before).toBe(600)
})

function executeScanner(file: string, env: NodeJS.ProcessEnv): string {
  let output = ''
  const modules: Record<string, unknown> = { fs, path, crypto,
    os: { homedir: () => env.HOME ?? env.CLAUDE_CONFIG_DIR, tmpdir: () => env.WT_VERIFIER_MARKER_DIR } }
  runInNewContext(`(function(){${fs.readFileSync(file, 'utf8')}\n})()`, {
    require: (name: string) => {
      if (!(name in modules)) throw new Error(`undeclared scanner dependency: ${name}`)
      return modules[name]
    }, Date, SharedArrayBuffer, Int32Array,
    Atomics: { wait: (_array: unknown, _index: number, _value: number, ms: number) => {
      instant += ms
      const callback = pendingWrite
      if (instant >= pendingWriteAt) { pendingWrite = undefined; callback?.() }
    } },
    process: { env, stdout: { write: (text: string) => { output += text } } },
  })
  return output
}

function execFileSync(binary: string, args: string[], options: { env: NodeJS.ProcessEnv; encoding: string; input?: string; timeout?: number }): string {
  expect(binary).toBe('node')
  expect(args).toHaveLength(1)
  expect(options.encoding).toBe('utf8')
  if (args[0] !== GUARD_HOOK) {
    expect(options.timeout).toBe(20000)
    return executeScanner(args[0]!, options.env)
  }
  let output = ''
  const root = options.env.WT_VERIFIER_MARKER_DIR!
  privateModule(new URL(`file://${GUARD_HOOK}`), root, {
    env: options.env, argv: ['node', GUARD_HOOK],
    stdout: { write: (text: string) => { output += text } },
    stderr: { write: (text: string) => { throw new Error(text) } },
  }, () => instant, { 'node:fs': { ...fs, writeFileSync,
    realpathSync: (file: string) => file === GUARD_HOOK ? GUARD_HOOK : fs.realpathSync(file),
    readFileSync: (file: string | number, encoding: BufferEncoding) => {
    if (file === 0) { expect(encoding).toBe('utf8'); return options.input }
    return fs.readFileSync(String(file), encoding)
  } } })
  return output
}

function spawn(binary: string, args: string[], options: { env: NodeJS.ProcessEnv }) {
  expect(binary).toBe('node')
  expect(args).toHaveLength(1)
  let write!: (text: string) => void
  return {
    stdout: { on: (event: string, callback: (text: string) => void) => { expect(event).toBe('data'); write = callback } },
    on: (event: string, callback: () => void) => {
      if (event === 'close') pendingScanner = () => { write(executeScanner(args[0]!, options.env)); callback() }
    },
  }
}

function setTimeout(callback: (value: undefined) => void, delay: number): void {
  expect(delay).toBe(250)
  pendingWriteAt = instant + delay
  callback(undefined)
  queueMicrotask(() => queueMicrotask(() => pendingScanner?.()))
}

// --------------------------------------------------------------------------
// Synthetic transcript fixtures (safe to commit — no real repo content, unlike
// the live wf_ transcripts that carry private-repo diffs).
// --------------------------------------------------------------------------

/** One jsonl transcript line: an assistant Bash tool_use with `command`. */
function bashTurn(command: string): string {
  return JSON.stringify({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command } }] },
  })
}

/** One jsonl transcript line: a user turn whose text carries a wt-meta label tag. */
function labeledUserTurn(label: string, extra = ''): string {
  return JSON.stringify({
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'text', text: `<!-- wt-meta label="${label}" phase="Verify" -->\n${extra}` }],
    },
  })
}

// A REAL opencode invocation shape (the bundled bridge's resolver arm: BIN=…opencode … "$BIN" run).
const POS_COMMAND =
  'TASKFILE="/tmp/oc-verify-$$.md" BIN="/home/x/.opencode/bin/opencode" ' +
  'cat > "$TASKFILE" <<WTX\n--- a/foo\n+++ b/foo\n@@ -1 +1 @@\nWTX\n' +
  'timeout 570 "$BIN" run "Verify the claim" -f "$TASKFILE" --model openai/gpt-5.4 < /dev/null'

// A SELF-ANSWER shape: probes for the binary + lists providers (NOT `run`), then greps the repo itself.
const NEG_COMMAND =
  'command -v opencode || find ~/.opencode/bin -name opencode; ' +
  '/home/x/.opencode/bin/opencode providers list; ' +
  'grep -rn "the claim under test" /home/x/project/src'

function makeRunDir(
  nonce: string,
  posLabel: string,
  negLabel: string,
  root = realpathSync(mkdtempSync(join(tmpdir(), 'prov-fixture-'))),
): { root: string; posJsonl: string; negJsonl: string } {
  const runDir = join(root, 'projects', 'testslug', 'testsess', 'subagents', 'workflows', 'wf_test')
  mkdirSync(runDir, { recursive: true })
  const posJsonl = [labeledUserTurn(posLabel, 'Adversarially verify.'), bashTurn(POS_COMMAND)].join('\n') + '\n'
  const negJsonl = [labeledUserTurn(negLabel, 'Adversarially verify.'), bashTurn(NEG_COMMAND)].join('\n') + '\n'
  writeFileSync(join(runDir, 'agent-pos001.jsonl'), posJsonl)
  writeFileSync(join(runDir, 'agent-neg001.jsonl'), negJsonl)
  // The checker's own transcript — carries the anchor nonce, no vote label markers.
  writeFileSync(join(runDir, 'agent-checker9.jsonl'), JSON.stringify({
    type: 'user',
    message: { role: 'user', content: [{ type: 'text', text: `PROVENANCE_ANCHOR: ${nonce}\nrun the command.` }] },
  }) + '\n')
  return { root, posJsonl, negJsonl }
}

type ScanResult = { anchored: boolean; results: Array<{ label: string; cliSeen: boolean | null }> }

/** The REAL shipped guard hook — the ONLY thing that writes the flush-immune cli-seen markers the
 *  scanner reads. Driving it as a subprocess (as plugin-hooks.test.ts does) locks the scanner's
 *  marker-key reconstruction to the hook's `markerPathFor` BY CONSTRUCTION (no formula copy). */
const GUARD_HOOK = fileURLToPath(new URL('../../../../plugin/bin/wt-verifier-cli-guard-hook.mjs', import.meta.url))

/** Default scanner env for tests: a SHORT poll deadline (so an intentionally-absent label does not
 *  wait the production default) and an ISOLATED, empty marker dir (so a stray /tmp marker from a
 *  real run never leaks into a fixture). Any key can be overridden per test via `extraEnv`. */
function scannerEnv(configRoot: string, extraEnv: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    CLAUDE_CONFIG_DIR: configRoot,
    WT_PROVENANCE_POLL_DEADLINE_MS: '1500',
    WT_PROVENANCE_POLL_INTERVAL_MS: '100',
    WT_VERIFIER_MARKER_DIR: realpathSync(mkdtempSync(join(tmpdir(), 'prov-nomarker-'))),
    ...extraEnv,
  }
}

/** Run the generated scanner as a real CommonJS file (top-level return needs the module
 *  wrapper — matches production, where the checker writes+runs it via a temp .cjs). */
function runScanner(source: string, configRoot: string, extraEnv: Record<string, string> = {}): ScanResult {
  const scanFile = join(mkdtempSync(join(tmpdir(), 'prov-scan-')), 'scan.cjs')
  writeFileSync(scanFile, source)
  // timeout guards against a scanner that fails to terminate (a pathological poll knob) hanging
  // the whole suite — such a run throws here (ETIMEDOUT), surfacing as a test failure not a hang.
  const out = execFileSync('node', [scanFile], { env: scannerEnv(configRoot, extraEnv), encoding: 'utf8', timeout: 20000 })
  return JSON.parse(out.split('\n', 1)[0]!)
}

/** Run the scanner as a NON-blocking child (for the poll test, which writes a vote transcript
 *  AFTER the first scan pass and asserts the poll recovers it). */
function spawnScanner(source: string, configRoot: string, extraEnv: Record<string, string> = {}): Promise<ScanResult> {
  const scanFile = join(mkdtempSync(join(tmpdir(), 'prov-scan-')), 'scan.cjs')
  writeFileSync(scanFile, source)
  const child = spawn('node', [scanFile], { env: scannerEnv(configRoot, extraEnv) })
  let out = ''
  child.stdout.on('data', (d) => { out += String(d) })
  return new Promise<ScanResult>((resolve, reject) => {
    child.on('error', reject)
    child.on('close', () => { try { resolve(JSON.parse(out.split('\n', 1)[0]!)) } catch (e) { reject(e) } })
  })
}

// --------------------------------------------------------------------------
describe('externalGateExpectation — arms ONLY on a registered external type', () => {
  it('is null for undefined verifierType (plain Claude verifier — never gated)', () => {
    expect(externalGateExpectation(undefined)).toBeNull()
  })
  it('resolves the opencode bridge type', () => {
    expect(externalGateExpectation('workflow-toolbox:opencode-verifier')?.id).toBe('opencode')
  })
  it('resolves the codex type', () => {
    expect(externalGateExpectation('codex:codex-rescue')?.id).toBe('codex')
  })
  it('is null for a registered-but-NON-external Claude specialist (false-positive invariant)', () => {
    expect(externalGateExpectation('magic-claude:ts-reviewer')).toBeNull()
    expect(externalGateExpectation('some:unknown-type')).toBeNull()
  })
})

describe('deriveProvenanceNonce', () => {
  it('is deterministic and shaped wtprov-XXXXXXXX (resume-cache safe)', () => {
    const a = deriveProvenanceNonce(['adversarialVerification:verify:0:0', 'adversarialVerification:verify:0:1'])
    const b = deriveProvenanceNonce(['adversarialVerification:verify:0:0', 'adversarialVerification:verify:0:1'])
    expect(a).toBe(b)
    expect(a).toMatch(/^wtprov-[0-9a-f]{8}$/)
  })
  it('differs when labels differ', () => {
    expect(deriveProvenanceNonce(['a:0'])).not.toBe(deriveProvenanceNonce(['a:1']))
  })
  it('folds claim content: same labels + different claims → different nonce (shrinks the collision set)', () => {
    const labels = ['adversarialVerification:verify:0:0']
    expect(deriveProvenanceNonce(labels, 'claim A')).not.toBe(deriveProvenanceNonce(labels, 'claim B'))
    // same labels + same claim content stays stable (resume-cache safe).
    expect(deriveProvenanceNonce(labels, 'claim A')).toBe(deriveProvenanceNonce(labels, 'claim A'))
  })
})

describe('parseProvenanceReply — tolerant, strict on cliSeen', () => {
  const labels = ['v:0', 'v:1', 'v:2']
  it('maps a clean JSON reply', () => {
    const reply = JSON.stringify({ anchored: true, results: [{ label: 'v:0', cliSeen: true }, { label: 'v:1', cliSeen: false }] })
    const m = parseProvenanceReply(reply, labels)
    expect(m.get('v:0')).toBe('seen')
    expect(m.get('v:1')).toBe('absent')
    expect(m.get('v:2')).toBe('undetermined') // not reported → fail-closed
  })
  it('extracts a results JSON object embedded in prose after unrelated JSON', () => {
    const reply = 'Here is the result: {"note":"not the scanner reply"}\n{"anchored":true,"results":[{"label":"v:0","cliSeen":true}]}\nDone.'
    expect(parseProvenanceReply(reply, labels).get('v:0')).toBe('seen')
  })
  it('extracts a results JSON object from a code fence', () => {
    const reply = '```json\n{"anchored":true,"results":[{"label":"v:0","cliSeen":true}]}\n```'
    expect(parseProvenanceReply(reply, labels).get('v:0')).toBe('seen')
  })
  it('extracts prose-only per-label cliSeen statements', () => {
    const reply = 'v:0: cliSeen true\nv:1: cliSeen false\n'
    const m = parseProvenanceReply(reply, labels)
    expect(m.get('v:0')).toBe('seen')
    expect(m.get('v:1')).toBe('absent')
    expect(m.get('v:2')).toBe('undetermined')
  })
  it('a null reply → all undetermined', () => {
    for (const p of parseProvenanceReply(null, labels).values()) expect(p).toBe('undetermined')
  })
  it('garbage → all undetermined', () => {
    for (const p of parseProvenanceReply('not json at all', labels).values()) expect(p).toBe('undetermined')
  })
  it('an empty reply → all undetermined', () => {
    for (const p of parseProvenanceReply('', labels).values()) expect(p).toBe('undetermined')
  })
  it('cliSeen null or non-boolean → undetermined (never trusted)', () => {
    const reply = JSON.stringify({ results: [{ label: 'v:0', cliSeen: null }, { label: 'v:1', cliSeen: 'true' }] })
    const m = parseProvenanceReply(reply, labels)
    expect(m.get('v:0')).toBe('undetermined')
    expect(m.get('v:1')).toBe('undetermined')
  })
  it('anchored:false WITH non-empty results is contradictory → all undetermined (fail closed)', () => {
    // The scanner only emits results once it has anchored the run dir, so a reply that
    // says anchored:false yet carries results is malformed/tampered — trust none of it.
    const reply = JSON.stringify({ anchored: false, results: [{ label: 'v:0', cliSeen: true }, { label: 'v:1', cliSeen: false }] })
    const m = parseProvenanceReply(reply, labels)
    expect(m.get('v:0')).toBe('undetermined')
    expect(m.get('v:1')).toBe('undetermined')
    expect(m.get('v:2')).toBe('undetermined')
  })
  it('anchored:false with EMPTY results is the normal not-anchored case → all undetermined', () => {
    const reply = JSON.stringify({ anchored: false, results: [] })
    for (const p of parseProvenanceReply(reply, labels).values()) expect(p).toBe('undetermined')
  })
})

describe('buildProvenanceCheckerPrompt', () => {
  it('requires verbatim stdout with both JSON and per-label prose carriers', () => {
    const prompt = buildProvenanceCheckerPrompt(
      externalGateExpectation('workflow-toolbox:opencode-verifier')!,
      'wtprov-x',
      ['v:0'],
    )
    expect(prompt).toContain('prints a JSON line followed by one `label: cliSeen true|false` line')
    expect(prompt).toContain('Return the command stdout VERBATIM as your entire reply')
    expect(prompt).toContain('Do NOT add a summary or paraphrase')
  })
})

describe('scanner e2e — drift-lock against the shipped signal', () => {
  const opencode = externalGateExpectation('workflow-toolbox:opencode-verifier')! // local (pattern's path)
  const shipped = expectationForAgentType('workflow-toolbox:opencode-verifier')!   // shipped (cross-check)
  const posLabel = 'adversarialVerification:verify:0:0'
  const negLabel = 'adversarialVerification:verify:0:1'

  it('classifies a real opencode run as cliSeen and a self-answer as not', () => {
    const nonce = deriveProvenanceNonce([posLabel, negLabel])
    const { root, posJsonl, negJsonl } = makeRunDir(nonce, posLabel, negLabel)
    const source = buildProvenanceScannerSource(opencode, nonce, [posLabel, negLabel])
    const out = runScanner(source, root)
    expect(out.anchored).toBe(true)
    const byLabel = new Map(out.results.map((r) => [r.label, r.cliSeen]))
    expect(byLabel.get(posLabel)).toBe(true)
    expect(byLabel.get(negLabel)).toBe(false)
    // Drift-lock: the shipped classifier must AGREE on the same transcript content.
    expect(parseTranscriptExternalCalls(posJsonl, shipped).cliCalls > 0).toBe(true)
    expect(parseTranscriptExternalCalls(negJsonl, shipped).cliCalls > 0).toBe(false)
  })

  it('discovers existing ~/.claude-* config profiles without naming them', () => {
    const home = mkdtempSync(join(tmpdir(), 'prov-home-'))
    const profile = join(home, '.claude-acme')
    const explicit = join(home, 'explicit-config')
    mkdirSync(explicit)
    const nonce = deriveProvenanceNonce([posLabel, negLabel])
    makeRunDir(nonce, posLabel, negLabel, profile)
    const source = buildProvenanceScannerSource(opencode, nonce, [posLabel, negLabel])

    const out = runScanner(source, explicit, { HOME: home, USERPROFILE: home })

    expect(out.anchored).toBe(true)
  })

  it('reports anchored:false when the nonce is absent (→ fail-closed upstream)', () => {
    const { root } = makeRunDir('wtprov-DIFFERENT', posLabel, negLabel)
    const source = buildProvenanceScannerSource(opencode, 'wtprov-notpresent', [posLabel])
    const out = runScanner(source, root)
    expect(out.anchored).toBe(false)
    expect(out.results).toEqual([])
  })

  it('a label with no matching transcript → cliSeen null (undetermined)', () => {
    const nonce = deriveProvenanceNonce([posLabel])
    const { root } = makeRunDir(nonce, posLabel, negLabel)
    const source = buildProvenanceScannerSource(opencode, nonce, [posLabel, 'adversarialVerification:verify:9:9'])
    const out = runScanner(source, root)
    const byLabel = new Map(out.results.map((r) => [r.label, r.cliSeen]))
    expect(byLabel.get(posLabel)).toBe(true)
    expect(byLabel.get('adversarialVerification:verify:9:9')).toBeNull()
  })

  it('credits a run whose `run` sits FAR past the old 20k cap (a50c1510: 33K heredoc) — RED before the linear matcher', () => {
    // The embedded scanner used to pre-cap each command to SCAN_MAX (20k) then test the capped
    // slice, so a `run` past 20k in a long heredoc was missed → the false-refuse this card fixes.
    // The linear matcher gets the FULL command (head/tail window) → the tail `run` is credited.
    const nonce = deriveProvenanceNonce([posLabel])
    const root = mkdtempSync(join(tmpdir(), 'prov-longrun-'))
    const runDir = join(root, 'projects', 'testslug', 'testsess', 'subagents', 'workflows', 'wf_long')
    mkdirSync(runDir, { recursive: true })
    const longRun =
      'BIN=/home/x/.opencode/bin/opencode\n' + 'x'.repeat(33_000) + '\ntimeout 570 "$BIN" run "verify" -f "$TASKFILE" < /dev/null'
    const jsonl = [labeledUserTurn(posLabel, 'Adversarially verify.'), bashTurn(longRun)].join('\n') + '\n'
    writeFileSync(join(runDir, 'agent-long001.jsonl'), jsonl)
    writeFileSync(
      join(runDir, 'agent-checker9.jsonl'),
      JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: `PROVENANCE_ANCHOR: ${nonce}\n` }] } }) + '\n',
    )
    const source = buildProvenanceScannerSource(opencode, nonce, [posLabel])
    const out = runScanner(source, root)
    expect(out.anchored).toBe(true)
    expect(new Map(out.results.map((r) => [r.label, r.cliSeen])).get(posLabel)).toBe(true)
    // The shipped classifier must AGREE on the full command (drift-lock).
    expect(parseTranscriptExternalCalls(jsonl, shipped).cliCalls > 0).toBe(true)
  })
})

describe('scanner e2e — step-3: flush-immune marker read + bounded poll (Path B false-undetermined fix)', () => {
  const opencode = externalGateExpectation('workflow-toolbox:opencode-verifier')!
  const posLabel = 'adversarialVerification:verify:0:0'
  const negLabel = 'adversarialVerification:verify:0:1'

  it('MARKER: credits a vote via the flush-immune marker written by the REAL guard hook (scanner↔hook key parity)', () => {
    // neg001's OWN transcript is a self-answer (NEG_COMMAND has no `run`) → the transcript scan
    // ALONE yields cliSeen=false. But the REAL guard hook, driven here on a REAL opencode run,
    // writes neg001's marker keyed by the SAME sha1(transcript_path + ':' + agent_id) the scanner
    // reconstructs. RED before step-3 (no marker read): negLabel=false. GREEN after: negLabel=true.
    const markerDir = realpathSync(mkdtempSync(join(tmpdir(), 'prov-marker-')))
    const nonce = deriveProvenanceNonce([posLabel, negLabel])
    const { root } = makeRunDir(nonce, posLabel, negLabel)
    // Path B transcript_path the hook keyed by = the shared session transcript = dirname^3(runDir)+'.jsonl'.
    const sessTp = join(root, 'projects', 'testslug', 'testsess') + '.jsonl'
    execFileSync('node', [GUARD_HOOK], {
      input: JSON.stringify({
        hook_event_name: 'PostToolUse',
        tool_name: 'Bash',
        tool_input: { command: POS_COMMAND },
        agent_id: 'neg001',
        agent_type: 'workflow-toolbox:opencode-verifier',
        transcript_path: sessTp,
      }),
      env: { ...process.env, WT_VERIFIER_MARKER_DIR: markerDir },
      encoding: 'utf8',
    })
    // The hook actually wrote exactly one marker (guards against a silent hook no-op masking a false RED).
    expect(readdirSync(markerDir).length).toBe(1)
    const source = buildProvenanceScannerSource(opencode, nonce, [posLabel, negLabel])
    const out = runScanner(source, root, { WT_VERIFIER_MARKER_DIR: markerDir })
    const byLabel = new Map(out.results.map((r) => [r.label, r.cliSeen]))
    expect(byLabel.get(negLabel)).toBe(true) // credited by the hook-written marker (own transcript has no `run`)
    expect(byLabel.get(posLabel)).toBe(true) // credited by its own transcript scan (has a real run)
  })

  it('MARKER: also keys off the per-agent transcript path (interactive-mode robustness)', () => {
    const markerDir = realpathSync(mkdtempSync(join(tmpdir(), 'prov-marker2-')))
    const nonce = deriveProvenanceNonce([posLabel, negLabel])
    const { root } = makeRunDir(nonce, posLabel, negLabel)
    const perAgentTp = join(root, 'projects', 'testslug', 'testsess', 'subagents', 'workflows', 'wf_test', 'agent-neg001.jsonl')
    execFileSync('node', [GUARD_HOOK], {
      input: JSON.stringify({
        hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: POS_COMMAND },
        agent_id: 'neg001', agent_type: 'workflow-toolbox:opencode-verifier', transcript_path: perAgentTp,
      }),
      env: { ...process.env, WT_VERIFIER_MARKER_DIR: markerDir }, encoding: 'utf8',
    })
    expect(readdirSync(markerDir).length).toBe(1)
    const out = runScanner(buildProvenanceScannerSource(opencode, nonce, [negLabel]), root, { WT_VERIFIER_MARKER_DIR: markerDir })
    expect(new Map(out.results.map((r) => [r.label, r.cliSeen])).get(negLabel)).toBe(true)
  })

  it('MARKER: absent marker + no CLI in transcript → still cliSeen=false (no false-positive, unchanged)', () => {
    const nonce = deriveProvenanceNonce([negLabel])
    const { root } = makeRunDir(nonce, posLabel, negLabel)
    // No hook run → empty isolated marker dir (scannerEnv default) → the scan governs → self-answer = false.
    const out = runScanner(buildProvenanceScannerSource(opencode, nonce, [negLabel]), root)
    expect(new Map(out.results.map((r) => [r.label, r.cliSeen])).get(negLabel)).toBe(false)
  })

  it('MARKER PER-UNIT (producer side): the REAL hook writes ONE marker for ONE agent; a sibling self-answer is NOT credited (no run-global leak)', () => {
    // The re-probe bleed the hook exists to prevent: a marker keyed by transcript_path ALONE is
    // run-GLOBAL (shared session transcript in Path B) → a sibling self-answer rides it. The hook
    // folds agent_id in; the scanner MUST reconstruct the SAME per-agent key. Two self-answer votes
    // (NEG_COMMAND: no `run`); the REAL producer (guard hook PostToolUse) writes a marker for ONLY
    // agent B. Invariant (per-unit): distinct markers ↔ distinct units. Locks the fix against a
    // regression to a run-global key (which would credit A too → labelA true → this test fails).
    const markerDir = realpathSync(mkdtempSync(join(tmpdir(), 'prov-perunit-')))
    const labelA = 'adversarialVerification:verify:0:0'
    const labelB = 'adversarialVerification:verify:0:1'
    const nonce = deriveProvenanceNonce([labelA, labelB])
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'prov-perunit-root-')))
    const runDir = join(root, 'projects', 'testslug', 'testsess', 'subagents', 'workflows', 'wf_pu')
    mkdirSync(runDir, { recursive: true })
    writeFileSync(join(runDir, 'agent-aaa.jsonl'), [labeledUserTurn(labelA, 'verify.'), bashTurn(NEG_COMMAND)].join('\n') + '\n')
    writeFileSync(join(runDir, 'agent-bbb.jsonl'), [labeledUserTurn(labelB, 'verify.'), bashTurn(NEG_COMMAND)].join('\n') + '\n')
    writeFileSync(
      join(runDir, 'agent-checker9.jsonl'),
      JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: `PROVENANCE_ANCHOR: ${nonce}\n` }] } }) + '\n',
    )
    const sessTp = join(root, 'projects', 'testslug', 'testsess') + '.jsonl'
    execFileSync('node', [GUARD_HOOK], {
      input: JSON.stringify({
        hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: POS_COMMAND },
        agent_id: 'bbb', agent_type: 'workflow-toolbox:opencode-verifier', transcript_path: sessTp,
      }),
      env: { ...process.env, WT_VERIFIER_MARKER_DIR: markerDir }, encoding: 'utf8',
    })
    expect(readdirSync(markerDir).length).toBe(1) // the producer wrote exactly ONE marker (per unit)
    const out = runScanner(buildProvenanceScannerSource(opencode, nonce, [labelA, labelB]), root, { WT_VERIFIER_MARKER_DIR: markerDir })
    const byLabel = new Map(out.results.map((r) => [r.label, r.cliSeen]))
    expect(byLabel.get(labelB)).toBe(true) // credited by ITS OWN producer-written marker
    expect(byLabel.get(labelA)).toBe(false) // NOT credited — no marker for A, no CLI: the marker is per-unit
  })

  it('POLL: recovers a vote transcript that only APPEARS after the first scan pass (flush-lag) — RED before the poll', async () => {
    // At scan start only the checker's own nonce transcript exists (anchoring works); the vote
    // transcript is written ~250ms in, simulating the per-subagent flush lag that drove the 32
    // false-undetermined. The bounded poll re-scans and recovers it. RED before: single pass → null.
    const nonce = deriveProvenanceNonce([posLabel])
    const root = mkdtempSync(join(tmpdir(), 'prov-poll-'))
    const runDir = join(root, 'projects', 'testslug', 'testsess', 'subagents', 'workflows', 'wf_poll')
    mkdirSync(runDir, { recursive: true })
    writeFileSync(
      join(runDir, 'agent-checker9.jsonl'),
      JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: `PROVENANCE_ANCHOR: ${nonce}\n` }] } }) + '\n',
    )
    const source = buildProvenanceScannerSource(opencode, nonce, [posLabel])
    const done = spawnScanner(source, root, { WT_PROVENANCE_POLL_DEADLINE_MS: '5000', WT_PROVENANCE_POLL_INTERVAL_MS: '100' })
    await new Promise((r) => setTimeout(r, 250))
    const jsonl = [labeledUserTurn(posLabel, 'Adversarially verify.'), bashTurn(POS_COMMAND)].join('\n') + '\n'
    writeFileSync(join(runDir, 'agent-pos001.jsonl'), jsonl)
    const out = await done
    expect(out.anchored).toBe(true)
    expect(new Map(out.results.map((r) => [r.label, r.cliSeen])).get(posLabel)).toBe(true)
  })

  it('POLL: a genuinely-absent label returns null within the bounded deadline (never hangs)', () => {
    const nonce = deriveProvenanceNonce([posLabel])
    const { root } = makeRunDir(nonce, posLabel, negLabel)
    const missing = 'adversarialVerification:verify:9:9'
    const t0 = Date.now()
    const out = runScanner(buildProvenanceScannerSource(opencode, nonce, [posLabel, missing]), root, {
      WT_PROVENANCE_POLL_DEADLINE_MS: '600', WT_PROVENANCE_POLL_INTERVAL_MS: '100',
    })
    const dt = Date.now() - t0
    const byLabel = new Map(out.results.map((r) => [r.label, r.cliSeen]))
    expect(byLabel.get(posLabel)).toBe(true)
    expect(byLabel.get(missing)).toBeNull() // fail-closed after the bounded poll gives up
    expect(dt).toBeLessThan(5000) // bounded — the poll did not hang on the absent label
  })

  it('POLL: sanitizes pathological poll knobs — a huge or Infinity interval still terminates within the deadline (no overshoot, no hang)', () => {
    // Review finding (cross-family, run codex gpt-5.6-terra): unvalidated poll env. Without the
    // sleep cap a huge interval overshoots the deadline by ~one interval; without num() an Infinity
    // interval/deadline never terminates on an unfound label. Both must stay bounded by the deadline.
    const nonce = deriveProvenanceNonce([posLabel])
    const { root } = makeRunDir(nonce, posLabel, negLabel)
    const missing = 'adversarialVerification:verify:9:9'
    const src = buildProvenanceScannerSource(opencode, nonce, [posLabel, missing])
    // (a) interval >> deadline: the sleep must be capped to the remaining budget (RED: sleep 100s).
    let t0 = Date.now()
    let out = runScanner(src, root, { WT_PROVENANCE_POLL_DEADLINE_MS: '400', WT_PROVENANCE_POLL_INTERVAL_MS: '100000' })
    expect(Date.now() - t0).toBeLessThan(6000)
    expect(new Map(out.results.map((r) => [r.label, r.cliSeen])).get(missing)).toBeNull()
    // (b) Infinity interval → sanitized to the default; still terminates at the deadline (RED: hang).
    t0 = Date.now()
    out = runScanner(src, root, { WT_PROVENANCE_POLL_DEADLINE_MS: '400', WT_PROVENANCE_POLL_INTERVAL_MS: 'Infinity' })
    expect(Date.now() - t0).toBeLessThan(6000)
    expect(new Map(out.results.map((r) => [r.label, r.cliSeen])).get(missing)).toBeNull()
  })
})

describe('runProvenanceChecker (FakeRuntime) — one checker call, fail-closed on failure', () => {
  const opencode = externalGateExpectation('workflow-toolbox:opencode-verifier')!
  const labels = ['adversarialVerification:verify:0:0', 'adversarialVerification:verify:0:1']

  it('parses the checker reply into per-label verdicts', async () => {
    const rt = new FakeRuntime({
      responses: [JSON.stringify({ anchored: true, results: [
        { label: labels[0]!, cliSeen: true },
        { label: labels[1]!, cliSeen: false },
      ] })],
    })
    const { map, replyOk } = await runProvenanceChecker(rt, opencode, labels, {
      label: `adversarialVerification:${PROVENANCE_CHECK_SUFFIX}`, model: 'haiku', nonce: 'wtprov-x',
    })
    expect(map.get(labels[0]!)).toBe('seen')
    expect(map.get(labels[1]!)).toBe('absent')
    expect(replyOk).toBe(true)
  })

  it('a null checker reply → all undetermined, replyOk false', async () => {
    const rt = new FakeRuntime({ responses: [null] })
    const { map, replyOk } = await runProvenanceChecker(rt, opencode, labels, {
      label: 'x', model: 'haiku', nonce: 'wtprov-x',
    })
    for (const p of map.values()) expect(p).toBe('undetermined')
    expect(replyOk).toBe(false)
  })

  it('a checker throw is caught → all undetermined (never crashes the run)', async () => {
    const rt = new FakeRuntime({ onAgent: () => { throw new Error('boom') } })
    const { map } = await runProvenanceChecker(rt, opencode, labels, { label: 'x', nonce: 'wtprov-x' })
    for (const p of map.values()) expect(p).toBe('undetermined')
  })
})
