// Integration: every harness-result case verifies the shipped selftest against real Node/shell
// adapters. The isolation and bin cases verify their dependency-free Node entry points.
// Privacy and URL-path cases inspect the actual shipped bytes, rather than invented fixtures.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import type { SpawnSyncReturns } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { producerCompletion } from './helpers/producer-completion.js'
// @ts-expect-error Plain ESM test-support script has no TypeScript declarations.
import { reapHeld } from '../../../test-support/held-processes.mjs'

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const PLUGINS = ['wt-secret-guard']
const PRIVATE_HOME_PATH = /\/home\/doublefx/
const PRIVATE_ID = /(?<!\d)\d{19}(?!\d)/
const NOTICE_LOCKS = [
  'D13 subagent denial names the unmeasured storage gap without touching the main transcript',
  'D14 read policy covers expansions, multiple paths, globs, envrc and backslashes',
  'D15 dated measurement comments remain beside measured adapters',
  'D17 history storage returns immediately after successful repair',
  'N1 tool result scrub stays console silent',
  'N2 Bash scrub stays console silent',
  'N3 origin prompt scrub stays console silent',
  'N4 inbound scrub stays console silent',
  'N5 main owner forwarding stays console silent',
  'N6 subagent owner forwarding stays console silent',
  'N7 common word registration scrub stays console silent',
  'N8 failure notices dedupe by session and fixed kind',
  'N9 diagnostic journal events do not alter aggregates or promotion',
  'N10 overlapping refusal drains attempt each entry at most once',
  'N10 partial refusal drain drops failed suffix',
  'N10 session outage does not suppress healthy refusal writes',
]
const RECOVERY_LOCKS = [
  'bulk vault fixtures restore their entry count before later hook tests',
  'N8 different text shares fixed notice identity',
  'N8 concurrent delivery reserves notice identity',
  'N8 failed delivery releases notice reservation',
  'N11 sessionId failure preserves subagent denial',
  'N11 uiLog failure preserves subagent denial',
  'N12 registration refusal reasons are closed enums',
  'N12 registration drain preserves refusal reasons',
]

// Integration boundary: this runs the shipped hook harness, including its real shell/OS adapters.
// The 180 s kill is containment, not a performance oracle. Bulk vault fixtures restore their state
// before later hooks: otherwise thousands of retained entries amplify publication and freshVault
// copy/reindex work until a loaded run consumes this entire budget. No budget increase fixes that.
const SELFTEST_BUDGET_MS = 180_000
const HOOK_MARGIN_MS = 15_000

// The selftest is CPU-bound: its shards run as concurrent processes, so a loaded machine still gives the whole
// selftest several cores' worth of time inside one budget.
const SELFTEST_SHARDS = 4
const RESULT_LINE = /^(?:PASS|SKIP|FAIL) /gm
const SHARD_SUMMARY = /^SELFTEST SHARD (\d+)\/(\d+) CASES (\d+) SWEEPS (\d+) BULK (\d+)$/m
// The selftest's bulk vault fixtures (selftest-isolation.mjs BULK_FIXTURE); each shard reports the ones it ran.
const SELFTEST_BULK_FIXTURES = 6

function runSelftestShard(plugin: string, shard: number) {
  return producerCompletion(process.execPath, [join(REPO_ROOT, 'plugins', plugin, 'hooks', 'hooks.selftest.mjs')], {
    cwd: REPO_ROOT, env: { ...process.env, WT_SELFTEST_SHARD: `${shard}/${SELFTEST_SHARDS}` },
  })
}

function runSelftest(plugin: string) {
  return Promise.all(Array.from({ length: SELFTEST_SHARDS }, (_, shard) => runSelftestShard(plugin, shard)))
}

/** One result for the lock checks: the first failing shard's status and signal, every shard's output. */
function mergedRun(shards: SpawnSyncReturns<string>[]): SpawnSyncReturns<string> {
  const failed = shards.find(run => run.status !== 0) ?? shards[0]!
  const stdout = shards.map(run => run.stdout).join('\n')
  const stderr = shards.map(run => run.stderr).join('\n')
  return { ...failed, stdout, stderr, output: [null, stdout, stderr] }
}

/** Each shard's announced case total and how many results it printed. */
function shardCounts(shards: SpawnSyncReturns<string>[]) {
  return shards.map((run) => {
    const summary = SHARD_SUMMARY.exec(run.stdout ?? '')
    return { summary: summary ? summary.slice(1).map(Number) : null, results: (run.stdout ?? '').match(RESULT_LINE)?.length ?? 0 }
  })
}

function selftestFailure(run: SpawnSyncReturns<string>): string {
  const lastLine = (run.stdout ?? '').trimEnd().split('\n').at(-1) ?? ''
  if (run.signal) return `selftest killed by ${run.signal} after the ${SELFTEST_BUDGET_MS} ms budget; last line: ${lastLine}`
  return run.stderr || run.stdout
}

function* files(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) yield* files(path)
    else if (entry.isFile()) yield path
  }
}

const SELFTEST_LOCKS = [
  'F1 range writer parses modified record before any write',
  'F1 storage preserves JSON lines and masks values shorter than their token',
  'F2 AWS slash key stays held and prefixed paths discriminate path branch',
  'F3 camel and acronym words are low distinctiveness',
  'F4 wrong code consumes confirmation and uppercase codes are withheld',
  'F4 outbound release grammar is refused on all tool inputs',
  'F5 masking precedes confirmation redaction and codes retire',
  'F5 expired codes leave redaction set',
  'F6 clean owner body with embedded trusted PIN goes unchanged',
  'F7 released ids cannot be minted again',
  'F8 routing precheck avoids discovering or holding body values',
  'F9 templates and repeated characters are ordinary shapes',
  'F11 confirmation key collision refuses rather than dropping field',
  'L1 ordinary generic shapes are masked with their key but never held',
  'L2 one character direct and contextual captures do not lock ordinary tools',
  'L3 distinctive mixed class and alternating case captures remain protected',
  'L4 two step owner release fully forgets and suppresses generic reholding',
  'L4 origin confirmation expiry and ui failure never grant release',
  'L4 UI only confirmation codes are withheld on every model facing guard channel',
  'L4 trusted provenance is monotonic on held and promoted reference hits',
  'L4 trusted aliases retain provenance after a token spelling becomes held',
  'L4 deletion republishes an empty held table and removes pending additions',
  'L5 fixed Atrium body adapter masks repeats base64 and repairs storage',
  'L5 body scrub merges overlap and preserves issued token boundaries',
  'L5 routing disabled nonadapter and residual findings fail closed',
  'L5 forwarded repair failures warn and subagent gaps journal',
  'L5 UI log failure does not block already clean body forwarding',
  'L5 owner channel reclassifies the actual rewritten event and refuses residual findings',
  'L6 trusted reference promotes an ephemeral value in place and holds before binding',
  'L7 ids are opaque random across instances and never hash value material',
  'prompt storage rewrites history display and nested pasted contents without changing unrelated lines or mode',
  'concurrent history appends survive every in-place overwrite byte-identical',
  'prompt storage locates the JSON-escaped secret and leaves valid same-length JSON',
  'not-found prompt storage warns exactly once without revealing the secret',
  'malformed prompt history is left untouched and does not repeat the storage notice',
  'compare-then-write mismatch writes nothing and keeps one secret-free notice',
  'history rewrite retries inside a bounded clock window when the record is initially absent',
  'prompt storage falls back from CLAUDE_CONFIG_DIR to HOME dot-claude',
  'sdk prompt storage rewrites an enqueue record written after prompt forwarding',
  'queue-operation targeting is independent of prompt origin and retries a late enqueue',
  'does not register an inert user-tier prompt.context guard',
  'inbound known-vendor credential is withheld with a visible revocation notice',
  'ordinary inbound message mentioning key is unchanged and answerable',
  'plain-line op credential output is scrubbed',
  'F1 whitespace registrations leave multiline Bash input unchanged',
  'F2 trimmed one to three character values are never held or masked',
  'F3 trimmed case insensitive common words are never held or masked',
  'F4 distinctive secrets retain inbound result stream and outbound protection',
  'F5 refused registration journals kind and count without values or hashes',
  'F6 under floor op reads refuse execution with a reason and register nothing',
  'F7 clipped op output spans cannot register newline or common word slices',
  'F8 under floor file references fail closed and stripped variants are never held',
  'F8b an empty file reference still binds, executes, and holds nothing',
  'F9 refused detections mask their first occurrence and journal on every registering hook path',
  'F10 common word data is private alphabetic lowercase deduplicated and complete',
  'F11 errored answer assembly publishes every refused registration before returning',
  'H1 refused detections cannot suppress overlapping held or accepted scrub spans',
  'H1 refused detections cannot suppress overlapping accepted detector spans',
  'H1 refused detections cannot release overlapping held tool results',
  'H1 refused detections cannot release overlapping held inbound values',
  'H1 refused detections cannot release overlapping held errored answers',
  'H1 refused detections cannot release held assistant final text after masked chunks',
  'R1 refused findings use ephemeral tokens in persisted input repair alongside accepted findings',
  'L5 common word membership cannot be mutated through module exports',
  'R2 ephemeral tokens are stable rehydratable and excluded from publication and later matching',
  'R2 ephemeral entries stay unheld after snapshot restore and on later assistant and prompt paths',
  'R2 ephemeral token references fail closed without binding',
  'R2 two Unicode code points are masked once but never held',
  'R2 merged held spans mask a refused union on every output path',
  'R2 inbound masks a held value made entirely of issued tokens',
  'R2 clipped suffix tokens preserve one pass rehydration without duplicating their parent',
  'complete concealed JSON output is scrubbed',
  'truncated concealed JSON output is scrubbed',
  'stderr-prefixed concealed JSON output is scrubbed',
  'trailing-line concealed JSON output is scrubbed',
  'concealed JSON escaped values are decoded while serialized bytes are scrubbed',
  'ordinary JSON values are not scrubbed',
  'malformed concealed JSON does not throw and scrubs its value',
  'double-quoted op reference rewrites with exactly one level of quoting',
  'single-quoted op reference rewrites with exactly one level of quoting',
  'op reference written to a tpl file is left literal',
  'V30 a heredoc that MENTIONS a reference triggers no op call and passes untouched',
  'V31 a command using our forms never runs a program whose name the guard cannot read literally, wherever bash reads a command name',
  'V32 a value the guard substituted is masked in that command output whatever its kind',
  'V33 the heredoc end matches bash exactly, and an uncertain heredoc refuses a command using our forms',
  'V34 overlapping detections are merged before replacement: no pattern unmasks what another masked',
  'V35 the source-keyword exemption covers a NAME value, never a quoted literal',
  'V36 the failure memory never exceeds its bound, in-flight resolutions included',
  'V37 ordinary commands using our forms are not refused for the syntax around them',
  'V38 a command using our forms never runs, through a listed external wrapper, a program whose name the guard cannot read literally',
  'V39 ordinary commands through a listed wrapper pass, and the op read form behind a wrapper is validated beside our forms',
  'V40 the verify9 bypasses never run a command using our forms',
  'V41 a token identifies exactly one value: no collision overwrites a vault entry',
  'V42 beside our forms only the allow-list grammar runs; without our forms every command passes byte-identical',
  'V43 the verify10 bypasses and masking failures are closed',
  'V44 beside our forms a word whose role or expansion is uncertain is refused',
  'V45 the verify11 bypasses and masking failures are closed',
  'V46 beside our forms: no continuation, no CR, no $[ ], keywords decoded, no xargs, idempotent tokens, newline variants masked',
  'V47 the verify12 bypasses and failures are closed',
  'V48 beside our forms every byte outside printable ASCII, space, tab and newline is refused, in every position',
  'V49 no lookup in the guard answers for an inherited property name',
  'V50 the verify13 findings are closed and the README describes what the code does',
  'V51 the host loads the module: no dynamic $.env.get, secret:env refuses with its reason, a compound keyword is named',
  'V52 the verify14 findings: no replacement is spelled like a held value; op is placed through redirections',
  'V53 the verify15 findings: an issued token stays usable after its spelling becomes a value; a comment ends op read; no message recommends secret:env',
  'V54 5,000 vault entries do not cause per-call vault scans',
  'V55 indexed scrubbing is byte-identical to the old algorithm over generated vault states',
  'V56 an excluded longer value does not hide an eligible prefix',
  'V57 every replacement token for a duplicate value retains eligibility',
  'V58 same-start alternatives preserve clipped merged-span token selection',
  'V59 empty values are never indexed and cannot hang scrubbing',
  'V60 oversized values use bounded matching and never escape in an exception',
  'V61 excluded values allocate no occurrences before eligibility filtering',
  'V62 prefix matching stays within the old per-entry bound for shared prefixes',
  'V63 excluded 4 KiB values complete under a 64 MB heap',
  'V64 duplicate values are filtered once before occurrence scanning',
  'V65 excluded absent prefixes do not scan a 16 million character output',
  'V66 the prefix index retains one entry reference and no per-character nodes',
  'V67 value-map lookup agrees with the old vault scan',
  'V68 long shared prefixes use one forward search per candidate value',
  'V69 impossible-length candidates are rejected before prefix traversal',
  'op reference in a sed search pattern is left literal',
  'op reference inside a larger quoted string is left literal',
  'already substituted op reference is not rewritten again',
  'email masking is off by default in prompts and tool results',
  'email masking option covers prompts and tool results',
  'IP masking is off by default in prompts and tool results',
  'IP masking option covers prompts and tool results',
  'destructuring defaults named like credentials pass through tool results',
  'object literal assignment expressions named like credentials pass through tool results',
  'function parameter defaults named like credentials pass through tool results',
  'short genuine credential assignments in command output remain scrubbed',
  'source-looking prefixes do not exempt a later credential assignment on the same line',
  'exported credential assignments are scrubbed from tool results',
  'exported credential assignments are scrubbed from inbound messages',
  'indented and diff-prefixed exported credentials are scrubbed',
  'exported source declarations pass while an exported credential is scrubbed',
  'UUID Exa API key in a provider client constructor is scrubbed',
  'bare UUID in a plain log line stays untouched',
  'Brave API key shape is scrubbed',
  'raw outbound values are refused on every governed tool without calling next',
  'field-aware outbound classification catches credential UUIDs but not bare run ids',
  'outbound fixture canonicalization and unsupported-tool branches fail closed',
  'reference-shaped outbound values and clean controls pass byte-identically',
  'denied tool input is repaired in place in the transcript by tool_use_id',
  'assistant stream masks every character-boundary split and scrubs the final answer',
  'assistant stream finally flushes held text while signed thinking remains untouched',
  'assistant stream remains bounded for long clean, detected, and unterminated private-key blocks',
  'AssistantMessage render masking is display-only and forwards only scrubbed props',
  'journal reload preserves records already present in the per-session file',
  'classic startup notice requires the flag and stays silent when Function Hooks are enabled',
  'R1 reference spans do not exempt adjacent raw assignments',
  'R2 network and delegated prompts are guarded while search results are scrubbed',
  'R3 transcript repair reads only a bounded tail above 4 MiB',
  'R3 a partial trailing transcript line retries after completion',
  'R3 replacement between compare and write fails closed on file identity',
  'R4 Windows prompt repair uses a shipped PowerShell -File adapter',
  'R5 assistant stream masks a long opaque known value split across flush boundaries',
  'V6 detected-prefix flush retains every byte of an incomplete known value',
  'V10 an incomplete known value is not released by a flush another detection triggers',
  'V11 a detected value straddling a prefix/tail cut is never released in halves',
  'stream fragment invariant holds at every split and every seeded chunking',
  'D1 turn.step leaves tool input chunks byte-identical for tool.call refusal',
  'D2 known vault values and their base64 forms are refused outbound',
  'D3 nested password findings carry the raw leaf into transcript repair',
  'D4 file references bind contents as data instead of shell source',
  'D5 explicit op read keeps account and failed prefetch refuses execution',
  'D6 journal appends from concurrent module instances without losing either event',
  'D7 resolver startup diagnostics never include arbitrary exception text',
  'D8 fixture paths receive no outbound allowance',
  'D9 every attachment is scrubbed and SessionStart hook origin still warns',
  'D10 Edit old_string can remove a leaked secret',
  'D11 refusal guidance is surface specific',
  'D12 declared turnId and index fields drive dedupe identities',
  ...NOTICE_LOCKS,
  ...RECOVERY_LOCKS,
]

function registerShardCoverageLock(plugin: string, shards: () => SpawnSyncReturns<string>[]): void {
  it(`${plugin} selftest shards together run every case once and every sweep in each shard`, () => {
    const counts = shardCounts(shards())
    const [, , cases = 0, sweeps = 0] = counts[0]?.summary ?? []
    expect(cases).toBeGreaterThan(0)
    expect(sweeps).toBeGreaterThan(0)
    expect(counts.map(count => count.summary?.slice(0, 4))).toEqual(counts.map((_, shard) => [shard, SELFTEST_SHARDS, cases, sweeps]))
    expect(counts.every(count => count.results > sweeps)).toBe(true)
    expect(counts.reduce((sum, count) => sum + count.results, 0)).toBe(cases + SELFTEST_SHARDS * sweeps)
    expect(counts.reduce((sum, count) => sum + (count.summary?.[4] ?? 0), 0)).toBe(SELFTEST_BULK_FIXTURES)
  })
}

function registerSelftestLocks(plugin: string): void {
  let shards: SpawnSyncReturns<string>[] = []
  let selftest: SpawnSyncReturns<string>

  beforeAll(async () => {
    shards = await runSelftest(plugin)
    selftest = mergedRun(shards)
  }, SELFTEST_BUDGET_MS + HOOK_MARGIN_MS)
  // afterEach reaping never runs when beforeAll itself times out: stop the selftest here too.
  afterAll(() => { reapHeld() })

  it(`${plugin} selftest exits successfully`, () => {
    expect(selftest.status, selftestFailure(selftest)).toBe(0)
  })
  registerShardCoverageLock(plugin, () => shards)

  for (const lock of SELFTEST_LOCKS) it(`${plugin}: ${lock}`, () => expect(selftest.stdout).toContain(`PASS ${lock}`))
}

function registerPrivacyLock(): void {
  it('contains no machine-specific home path or private 19-digit identifier', () => {
    const hits: string[] = []
    for (const plugin of PLUGINS) for (const file of files(join(REPO_ROOT, 'plugins', plugin))) {
      const text = readFileSync(file, 'utf8')
      if (PRIVATE_HOME_PATH.test(text) || PRIVATE_ID.test(text)) hits.push(relative(REPO_ROOT, file))
    }
    expect(hits).toEqual([])
  })
}

describe('shipped private plugins', () => {
  for (const plugin of PLUGINS) registerSelftestLocks(plugin)

  registerPrivacyLock()
})

it('secret-guard bulk fixture isolation restores state and clock on success and failure', () => {
  const run = spawnSync(process.execPath, ['--test', join(REPO_ROOT, 'plugins/wt-secret-guard/hooks/selftest-isolation.test.mjs')], {
    cwd: REPO_ROOT, encoding: 'utf8',
  })
  expect(run.status, run.stdout + run.stderr).toBe(0)
})

describe('shipped private plugin path derivation', () => {
  // On Windows a file URL's pathname is `/D:/a/...`: spawning it resolved to `D:\D:\a\...` (MODULE_NOT_FOUND) and a
  // main-module guard comparing it with process.argv[1] never matched. fileURLToPath gives the platform path.
  it('derives file paths from import.meta.url with fileURLToPath, never URL.pathname', () => {
    const hits: string[] = []
    for (const plugin of PLUGINS) for (const file of files(join(REPO_ROOT, 'plugins', plugin))) {
      if (/import\.meta\.url\)\.pathname/.test(readFileSync(file, 'utf8'))) hits.push(relative(REPO_ROOT, file))
    }
    expect(hits).toEqual([])
  })
})

// The plugins' command-hook binaries carry their own node:test locks; run them where they live so each
// plugin stays dependency-free.
describe('shipped private plugin binaries', () => {
  for (const plugin of PLUGINS) {
    it(`${plugin} bin node tests pass`, () => {
      const binDir = join(REPO_ROOT, 'plugins', plugin, 'bin')
      const tests = readdirSync(binDir).filter((name) => name.endsWith('.test.mjs')).map((name) => join(binDir, name))
      expect(tests.length, `${plugin} ships no bin tests`).toBeGreaterThan(0)
      const run = spawnSync(process.execPath, ['--test', '--test-timeout=60000', ...tests], { cwd: REPO_ROOT, encoding: 'utf8', timeout: SELFTEST_BUDGET_MS })
      expect(run.status, `${run.stdout}\n${run.stderr}`.slice(-12_000)).toBe(0)
    }, process.platform === 'win32' ? 90_000 : 45_000)
  }
})
