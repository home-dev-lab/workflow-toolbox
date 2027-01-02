import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { publishWholeFile } from './host/lifecycle-file-write.mjs'
import { resolveAgentSdkRequire } from './sdk-resolution.mjs'

const NAME = 'sdk-wave-lifecycle'
const terminal = (file) => {
  try { return /(?:^|\n)EXIT=(\S+)\s*$/.exec(fs.readFileSync(file, 'utf8'))?.[1] ?? null } catch { return null }
}
const sentenceCount = (value) => (value.match(/[^.!?]+[.!?](?:\s|$)/g) ?? []).length
const toolResult = (text) => ({ content: [{ type: 'text', text }] })
const MAX_DIFF_BYTES = 200 * 1024
const TERMINAL_STATES = new Set(['accepted', 'escalated', 'rejected', 'undecided'])
const RECEIPTS_FOR_ACCEPT = ['pilot', 'typecheck', 'lint', 'test', 'clean-tree', 'report-findings-check', 'fidelity-verify']
const STATE_AFTER = { accept: 'accepted', escalate: 'escalated', reject: 'rejected' }
const NEXT_STATES = { pending: ['piloting'], piloting: ['judging'], judging: [...TERMINAL_STATES] }
const refuse = (message) => `refused: ${message}`

function waveEvidence({ root, receipts }) {
  const cardFile = (card, name) => path.join(root, 'cards', String(card.id), name)
  const receipt = (card, name) => card.receipts?.[name] ?? receipts[String(card.id)]?.[name] ?? cardFile(card, `${name}.log`)
  const safeFile = (file) => {
    const resolved = path.resolve(file)
    const target = fs.existsSync(resolved) ? fs.realpathSync(resolved) : resolved
    const relative = path.relative(fs.realpathSync(root), target)
    if (relative.startsWith('..') || path.isAbsolute(relative)) return null
    return resolved
  }
  const read = (card, kind, fallback) => {
    const file = safeFile(card[kind] ?? fallback)
    if (!file) return refuse(`${kind} outside wave directory: ${card[kind]}`)
    try { return fs.readFileSync(file, 'utf8') } catch { return refuse(`missing ${kind}: ${file}`) }
  }
  const doneBullets = (card) => {
    try {
      const file = safeFile(card.cardPath ?? cardFile(card, 'card.md'))
      if (!file) return []
      const text = fs.readFileSync(file, 'utf8')
      const section = /## Definition of done\s*\n([\s\S]*?)(?=\n## |$)/i.exec(text)?.[1] ?? ''
      return section.split(/\r?\n/).filter((line) => /^- /.test(line))
    } catch { return [] }
  }
  const diffRefusal = (card) => {
    const diff = safeFile(card.diffPath ?? cardFile(card, 'diff.patch'))
    if (!diff) return refuse(`diff outside wave directory: ${card.diffPath}`)
    try { return fs.readFileSync(diff, 'utf8').trim() ? null : refuse(`missing non-empty diff: ${diff}`) } catch { return refuse(`missing non-empty diff: ${diff}`) }
  }
  return { cardFile, receipt, read, doneBullets, diffRefusal }
}

function acceptRefusal(evidence, card) {
  const missing = RECEIPTS_FOR_ACCEPT.find((name) => terminal(evidence.receipt(card, name)) !== '0')
  if (missing) return refuse(`missing ${missing} EXIT=0 receipt: ${evidence.receipt(card, missing)}`)
  return evidence.diffRefusal(card)
}

function rejectRefusal(evidence, card) {
  const pilot = terminal(evidence.receipt(card, 'pilot'))
  return pilot === '1' || pilot === '2' ? refuse(`pilot EXIT=${pilot} requires escalate: ${evidence.receipt(card, 'pilot')}`) : null
}

function decisionRefusal(evidence, card, { decision, assessment }) {
  const refusal = { accept: acceptRefusal, reject: rejectRefusal }[decision]?.(evidence, card)
  if (refusal) return refusal
  const needed = evidence.doneBullets(card).length
  const covered = sentenceCount(assessment ?? '')
  return covered < needed ? refuse(`assessment covers ${covered} of ${needed} bullets`) : null
}

function publishDecision(evidence, card, { decision, reason, assessment }) {
  const file = evidence.cardFile(card, 'decision.json')
  try {
    publishWholeFile(file, `${JSON.stringify({ decision, reason, assessment }, null, 2)}\n`)
    return null
  } catch (error) {
    return refuse(`cannot write ${file}: ${error.message}`)
  }
}

function decide({ evidence, byId, states, handled }, args) {
  const card = byId.get(String(args.cardId))
  if (!card) return refuse(`unknown card: ${args.cardId}`)
  const shape = JSON.stringify(args)
  if (!args.tool_use_id) return refuse('missing tool_use_id')
  const previous = handled.get(args.tool_use_id)
  if (previous) return previous.shape === shape ? previous.result : refuse('unique tool_use_id')
  if (states[card.id] !== 'judging') return refuse(`card ${card.id} is ${states[card.id]}, expected judging`)
  const refusal = decisionRefusal(evidence, card, args) ?? publishDecision(evidence, card, args)
  if (refusal) return refusal
  states[card.id] = STATE_AFTER[args.decision]
  const result = `decided ${args.decision} card=${card.id}`
  handled.set(args.tool_use_id, { shape, result })
  return result
}

function readDiff(evidence, card, limit) {
  const value = evidence.read(card, 'diffPath', evidence.cardFile(card, 'diff.patch'))
  return Buffer.byteLength(value) <= limit ? value : Buffer.from(value).subarray(0, limit).toString()
}

function writeJudgment(wave, { content, tool_use_id: id }) {
  const shape = JSON.stringify({ content, tool_use_id: id })
  const previous = id ? wave.handled.get(id) : undefined
  if (previous) return previous.shape === shape ? previous.result : refuse('unique tool_use_id')
  if (!/^## Independent Review\b/m.test(content) || !/^## Decisions\b/m.test(content)) return refuse('judgment requires ## Independent Review and ## Decisions')
  fs.writeFileSync(path.join(wave.root, 'judgment.md'), content)
  wave.judgmentWritten = true
  const result = 'judgment written'
  if (id) wave.handled.set(id, { shape, result })
  return result
}

function oneAtATime() {
  let serial = Promise.resolve()
  return async (work) => {
    const prior = serial
    let release
    serial = new Promise((done) => { release = done })
    await prior
    try { return await work() } finally { release() }
  }
}

function waveTools(wave, { tool, z }) {
  const queued = oneAtATime()
  const { evidence, byId } = wave
  const answer = (work) => queued(() => toolResult(work()))
  const withCard = (cardId, work) => {
    const card = byId.get(String(cardId))
    return card ? work(card) : refuse(`unknown card: ${cardId}`)
  }
  const diffWithin = (cardId, limit) => limit > MAX_DIFF_BYTES ? refuse(`maxBytes exceeds ${MAX_DIFF_BYTES}`) : withCard(cardId, (card) => readDiff(evidence, card, limit))
  return [
    tool('wave_state', 'Read wave states.', {}, async () => toolResult(JSON.stringify(waveState(wave)))),
    tool('read_card', 'Read a card snapshot.', { cardId: z.string() }, async ({ cardId }) => answer(() => withCard(cardId, (card) => evidence.read(card, 'cardPath', evidence.cardFile(card, 'card.md'))))),
    tool('read_card_report', 'Read a pilot report.', { cardId: z.string() }, async ({ cardId }) => answer(() => withCard(cardId, (card) => evidence.read(card, 'reportPath', evidence.cardFile(card, 'pilot-report.md'))))),
    tool('read_diff', 'Read a bounded card diff.', { cardId: z.string(), maxBytes: z.number().int().positive().optional() }, async ({ cardId, maxBytes }) => answer(() => diffWithin(cardId, maxBytes ?? MAX_DIFF_BYTES))),
    tool('decide', 'Record a review decision.', { cardId: z.string(), decision: z.enum(['accept', 'escalate', 'reject']), reason: z.string(), assessment: z.string(), tool_use_id: z.string() }, async (args) => answer(() => decide(wave, args))),
    tool('write_judgment', 'Write model judgment prose.', { content: z.string(), tool_use_id: z.string().optional() }, async (args) => answer(() => writeJudgment(wave, args))),
  ]
}

function waveState({ states, judgmentWritten }) {
  return { cards: { ...states }, judgmentWritten, allDecided: Object.values(states).every((state) => TERMINAL_STATES.has(state)) }
}

function setCardState({ byId, states }, cardId, state) {
  const id = String(cardId)
  if (!byId.has(id)) throw new Error(`unknown card: ${id}`)
  if (!(NEXT_STATES[states[id]] ?? []).includes(state)) throw new Error(`invalid wave state edge ${states[id]}->${state}`)
  states[id] = state
}

export function createWaveServer({ waveDir, cards, receipts = {}, sdk = null, sdkRequire = null }) {
  const require = sdkRequire ?? resolveAgentSdkRequire({ projectDir: waveDir })
  const { createSdkMcpServer, tool } = sdk ?? require('@anthropic-ai/claude-agent-sdk')
  // zod belongs to the SDK install selected by the shared resolver, not to the caller.
  const { z } = createRequire(require.resolve('@anthropic-ai/claude-agent-sdk'))('zod')
  const root = path.resolve(waveDir)
  fs.mkdirSync(root, { recursive: true })
  const wave = {
    root,
    evidence: waveEvidence({ root, receipts }),
    byId: new Map(cards.map((card) => [String(card.id), card])),
    states: Object.fromEntries(cards.map((card) => [String(card.id), 'pending'])),
    handled: new Map(),
    judgmentWritten: false,
  }
  const server = createSdkMcpServer({ name: NAME, version: '1.0.0', tools: waveTools(wave, { tool, z }) })
  Object.defineProperty(server, 'state', { value: () => waveState(wave) })
  Object.defineProperty(server, 'setCardState', { value: (id, state) => setCardState(wave, id, state) })
  return server
}
