import { readWaveExport } from './host/wave-facts.mjs'
import { createBoardClient, resolveBoardPointer } from './board-http-client.mjs'
import { resolveWorkflowToolboxOption } from './plugin-options.mjs'
import { parseDependsOn } from './depends-on-parser.mjs'
import { errorText } from './wave-facts-checks.mjs'

export class WaveUsageError extends Error {}

function requireArray(value, name) {
  if (!Array.isArray(value)) throw new WaveUsageError(`provide ${name} as an array in --cards-file`)
  return value
}

function exportCard(card) {
  if (!card || typeof card.id !== 'string' || typeof card.description !== 'string') {
    throw new WaveUsageError('provide string id and description for every card in --cards-file')
  }
  for (const field of ['name', 'list', 'updatedAt']) {
    if (typeof card[field] !== 'string') throw new WaveUsageError(`provide card ${card.id} ${field} in --cards-file`)
  }
  if (!Number.isInteger(card.commentsTotal) || card.commentsTotal < 0) throw new WaveUsageError(`provide non-negative commentsTotal for card ${card.id}`)
  requireArray(card.labels, 'card labels')
  requireArray(card.comments, 'card comments')
  if (card.labels.some((label) => typeof label !== 'string')) throw new WaveUsageError('provide label names as strings')
  if (card.comments.some((comment) => typeof comment?.text !== 'string')) throw new WaveUsageError('provide comment text as strings')
  return { ...card }
}

function exportSource(file) {
  let data
  try { data = JSON.parse(readWaveExport(file)) }
  catch (error) { throw new WaveUsageError(`provide a readable JSON --cards-file: ${errorText(error)}`) }
  const candidates = requireArray(data?.candidates, 'candidates').map(exportCard)
  if (!candidates.length) throw new WaveUsageError('provide at least one candidate in --cards-file')
  const others = requireArray(data.others, 'others').map(exportCard)
  const all = [...candidates, ...others]
  if (new Set(all.map((card) => card.id)).size !== all.length) throw new WaveUsageError('provide unique candidate and dependency ids in --cards-file')
  const lists = requireArray(data.board?.lists, 'board.lists')
  return { candidates, allCards: new Map(all.map((card) => [card.id, card])), lists,
    source: { mode: 'export', detail: `${file} (exportedAt: ${data.exportedAt ?? 'unknown'})` } }
}

function liveLabels(card, board) {
  const names = new Map((board.labels ?? []).map((label) => [String(label.id), label.name]))
  // A Planka card carries label links (cardLabels: { labelId }); older shapes carry labels or labelIds.
  const links = card.cardLabels?.map((link) => link.labelId)
  return (card.labels ?? card.labelIds ?? links ?? []).map((label) => {
    if (typeof label === 'object') return label.name ?? names.get(String(label.id)) ?? String(label.id)
    return names.get(String(label)) ?? String(label)
  })
}

function liveList(card, board) {
  return card.list?.name ?? card.listName ?? (typeof card.list === 'string' ? card.list : undefined)
    ?? board.lists.find((item) => String(item.id) === String(card.listId))?.name
}

function liveTimes(card) {
  return { updatedAt: card.updatedAt ?? null, commentsTotal: card.commentsTotal ?? card.commentsCount ?? null, comments: [] }
}

function liveCard(result, board, id) {
  const card = result?.card ?? result
  if (!card || String(card.id) !== id) throw new Error(`malformed get_card result for ${id}`)
  const list = liveList(card, board)
  if (!list) throw new Error(`no list name for card ${id}`)
  if (typeof card.description !== 'string') throw new Error(`missing description for card ${id}`)
  return { id, name: card.name ?? card.title ?? '', list, labels: liveLabels(card, board),
    description: card.description, ...liveTimes(card) }
}

function commentPage(result, card) {
  const comments = Array.isArray(result) ? result : result?.comments ?? result?.items
  if (!Array.isArray(comments)) throw new Error(`malformed get_comments result for ${card.id}`)
  const total = result.total ?? card.commentsTotal
  if (!Number.isInteger(total) || total < 0) throw new Error(`missing comment total for ${card.id}`)
  return { comments, total }
}

function appendComments(card, comments, seen) {
  for (const comment of comments) {
    if (typeof comment.id !== 'string' || typeof comment.text !== 'string') throw new Error(`malformed comment for ${card.id}`)
    if (seen.has(comment.id)) throw new Error(`repeated comment ${comment.id}; pagination made no progress`)
    seen.add(comment.id)
    card.comments.push(comment)
  }
}

async function readComments(client, card) {
  const seen = new Set()
  const limit = 100
  for (let page = 0; page < 1000; page += 1) {
    const result = await client.getComments(card.id, { limit, offset: card.comments.length })
    const { comments, total } = commentPage(result, card)
    card.commentsTotal = total
    appendComments(card, comments, seen)
    if (card.comments.length >= total || comments.length === 0) return
  }
  throw new Error(`comment page limit reached for ${card.id}`)
}

async function readCandidate(client, board, id) {
  let card
  try { card = liveCard(await client.getCard(id), board, id) }
  catch (error) { return { id, name: '', error: errorText(error) } }
  try { await readComments(client, card) }
  catch (error) { card.commentsError = errorText(error) }
  return card
}

async function readDependencies(client, board, candidates, allCards) {
  const ids = new Set(candidates.flatMap((card) => parseDependsOn(card.description).ids))
  for (const id of ids) {
    if (allCards.has(id)) continue
    try { allCards.set(id, liveCard(await client.getCard(id), board, id)) }
    catch (error) { allCards.set(id, { id, error: errorText(error) }) }
  }
}

function liveDescriptor(url, options, pointer) {
  return { mode: 'live', detail: `${url || '(no board URL)'} board ${options.boardId ?? pointer?.boardId ?? '(missing)'}` }
}

function createLiveClient(options, url, pointer) {
  if (!url) throw new Error('set --board-url or planka_mcp_url')
  return createBoardClient({ url, boardId: options.boardId ?? pointer?.boardId, fetch: options.fetch })
}

async function liveSource(options) {
  const url = options.boardUrl ?? resolveWorkflowToolboxOption('planka_mcp_url').value
  const pointer = options.boardId ? null : resolveBoardPointer(options.cwd ?? process.cwd())
  const source = liveDescriptor(url, options, pointer)
  let board, client
  try {
    client = createLiveClient(options, url, pointer)
    const result = await client.getBoard()
    board = result?.board ?? result
    if (!Array.isArray(board?.lists)) throw new Error('malformed get_board result: no lists')
  } catch (error) {
    return { source, lists: [], allCards: new Map(), candidates: options.cards.map((id) => ({ id, name: '', error: errorText(error) })) }
  }
  const candidates = []
  for (const id of options.cards) candidates.push(await readCandidate(client, board, id))
  const allCards = new Map(candidates.map((card) => [card.id, card]))
  await readDependencies(client, board, candidates, allCards)
  return { source, lists: board.lists.map((list) => list.name), candidates, allCards }
}

export async function readSource(options) {
  return options.cardsFile ? exportSource(options.cardsFile) : liveSource(options)
}
