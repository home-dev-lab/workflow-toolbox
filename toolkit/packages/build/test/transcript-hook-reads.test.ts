import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { expect, it } from 'vitest'
import { moduleSandbox } from './helpers/module-sandbox.js'

const bin = fileURLToPath(new URL('../../../../plugin/bin/', import.meta.url))

function functionSource(file: string, name: string) {
  const source = readFileSync(bin + file, 'utf8')
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const node = tree.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === name)
  if (!node) throw new Error(`Missing function ${name}`)
  return node.getText(tree).replace(/^export /, '')
}

function probe(file: string, name: string, text: string, bounded: boolean) {
  const bytes = Buffer.from(text)
  const requests: number[] = []
  const fs = {
    existsSync: () => true, statSync: () => ({ size: bytes.length }),
    readFileSync: () => { if (bounded) throw new Error('whole transcript read refused'); return text },
    openSync: () => 1, fstatSync: () => ({ size: bytes.length }), closeSync: () => {},
    readSync: (_fd: number, buffer: Buffer, offset: number, length: number, position: number) => {
      requests.push(length)
      return bytes.copy(buffer, offset, position, position + length)
    },
  }
  let implementation = functionSource(file, name)
  if (!bounded) implementation = implementation.replace(/readTranscriptTail\(([^,]+), ([^)]+)\)/g, "readFileSync($1, 'utf8').slice(-($2))")
  const helpers = name === 'contextPct' ? ['contextUsagePct', 'contextRecord'].map((name) => functionSource(file, name)).join('\n') : ''
  const source = `import { readTranscriptTail } from './lib/transcript-read.mjs';
    import { existsSync, statSync, readFileSync } from 'node:fs';
    const assistantUsage = parsed => parsed?.type === 'assistant' ? parsed?.message?.usage : null;
    ${helpers}; ${implementation}; export const call = ${name}`
  const sandbox = moduleSandbox({ 'node:fs': fs }, {}, (path) => path === bin + 'probe.mjs' ? source : readFileSync(path, 'utf8'))
  return { call: sandbox.load(bin + 'probe.mjs').call as (input: unknown) => unknown, requests }
}

it('actionability preserves context verdicts while refusing whole transcript reads', () => {
  for (const suffix of ['{"type":"assistant","message":{"usage":{"input_tokens":180000}}}',
    '{"subtype":"compact_boundary"}', 'malformed']) {
    const text = 'é😀'.repeat(100000) + '\n' + suffix
    const old = probe('wt-actionable-gate-hook.mjs', 'contextPct', text, false)
    const bounded = probe('wt-actionable-gate-hook.mjs', 'contextPct', text, true)
    expect(bounded.call('/transcript')).toEqual(old.call('/transcript'))
    expect(bounded.requests.length).toBeGreaterThan(0)
    expect(bounded.requests.reduce((sum, n) => sum + n, 0)).toBeLessThanOrEqual(4 * 262144)
  }
})

it('escalation preserves its outgoing window including a cut first record', () => {
  const text = '漢😀'.repeat(200000) + '\n```\nI authorize a test\n```'
  const old = probe('wt-escalation-journal-hook.mjs', 'outgoingText', text, false)
  const bounded = probe('wt-escalation-journal-hook.mjs', 'outgoingText', text, true)
  expect(bounded.call({ transcript_path: '/transcript' })).toBe(old.call({ transcript_path: '/transcript' }))
  expect(bounded.requests.reduce((sum, n) => sum + n, 0)).toBeLessThanOrEqual(4 * 262144)
})

it('quota proxy route bounds the transcript read without changing its character window', () => {
  const source = readFileSync(bin + 'wt-quota-watch.mjs', 'utf8')
  expect(source).toContain('transcriptTail = readTranscriptTail(transcriptPath, 64 * 1024)')
  expect(source).not.toMatch(/readFileSync\(transcriptPath/)
})

it('arc-watch streams all records rather than losing an older maximum timestamp', () => {
  const source = readFileSync(bin + 'wt-arc-watch.mjs', 'utf8')
  expect(functionSource('wt-arc-watch.mjs', 'transcriptEnd')).not.toContain('readFileSync')
  expect(source).toContain('transcriptLines(file)')
})

it('verifier uses streamed records for both command searches and the default guard scan', () => {
  expect(functionSource('wt-verifier-cli-guard-hook.mjs', 'resolveEnvelopeBatchPathA')).not.toContain('fs.readFileSync')
  expect(functionSource('wt-verifier-cli-guard-hook.mjs', 'decidePreToolUse')).not.toContain('fs.readFileSync')
})

it('arc-watch end summary matches the original reduction across malformed and out-of-order records', () => {
  const names = ['scanTranscriptEnd', 'parseRecord', 'typedRecord', 'isCleanEndTurn', 'isConfirmableFinalRecord']
  const code = names.map((name) => functionSource('wt-arc-watch.mjs', name)).join('\n')
  const records = [
    { type: 'assistant', timestamp: '2026-01-03T00:00:00.000Z', message: { role: 'assistant', stop_reason: 'end_turn' } },
    { type: 'user', timestamp: '2026-01-01T00:00:00.000Z' },
    { type: 'observer-ref', timestamp: '2026-01-09T00:00:00.000Z' }, null, {},
  ]
  const source = `import { lastRealRecordTimestampMs } from './lib/stop-correlation.mjs';
    const CONVERSATIONAL_RECORD_TYPES = new Set(['user','assistant']);
    const howItEnded = record => ({cleanly: record !== null && isCleanEndTurn(record), confirmable: isConfirmableFinalRecord(record)});
    ${code}; export const scan = scanTranscriptEnd;`
  for (let end = 0; end <= records.length; end++) {
    const selected = records.slice(0, end)
    const lines = selected.map((record) => JSON.stringify(record))
    const sandbox = moduleSandbox({ './lib/transcript-read.mjs': {},
      'lines': {} }, { transcriptLines: () => lines },
    (path) => path === bin + 'probe.mjs' ? source : readFileSync(path, 'utf8'))
    const scan = sandbox.load(bin + 'probe.mjs').scan as (file: string) => unknown
    const last = selected.filter((r) => !r || !('type' in r) || ['assistant', 'user'].includes(r.type)).at(-1)
    expect(scan('/transcript')).toEqual({ lastRecordMs: end ? Date.parse('2026-01-03T00:00:00.000Z') : null,
      cleanly: last?.type === 'assistant', confirmable: last?.type === 'assistant' })
  }
})

it('verifier finds a command before a long suffix without materializing the transcript', () => {
  const source = `import { textLines } from './lib/transcript-read.mjs';
    const matchesCli = command => command === 'opencode run test';
    const isBashBlock = block => block && block.type === 'tool_use' && block.name === 'Bash';
    const exactBashCommand = (block, command) => block?.input?.command === command;
    const recordBlocks = record => record?.message?.content;
    ${['parsedTranscriptRecord', 'countRecordCliInvocations', 'recordContainsExactCommand'].map((name) => functionSource('wt-verifier-cli-guard-hook.mjs', name)).join('\n')};
    ${functionSource('wt-verifier-cli-guard-hook.mjs', 'countCliInvocations')};
    ${functionSource('wt-verifier-cli-guard-hook.mjs', 'transcriptContainsExactCommand')};
    export {countCliInvocations, transcriptContainsExactCommand};`
  const api = moduleSandbox({}, {}, (path) => path === bin + 'probe.mjs' ? source : readFileSync(path, 'utf8')).load(bin + 'probe.mjs')
  const match = JSON.stringify({ message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'opencode run test' } }] } })
  const lines = [match, ...Array<string>(100000).fill('{}'), 'malformed']
  const count = api.countCliInvocations as (lines: Iterable<string> | string, signature: object) => number
  const contains = api.transcriptContainsExactCommand as (lines: Iterable<string> | string, command: string) => boolean
  expect(count(lines.values(), {})).toBe(count(lines.join('\n'), {}))
  expect(count(lines.values(), {})).toBe(1)
  expect(contains(lines.values(), 'opencode run test')).toBe(true)
  expect(contains(lines.values(), 'other')).toBe(false)
})
