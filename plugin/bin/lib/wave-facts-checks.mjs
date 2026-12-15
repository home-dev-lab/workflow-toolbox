import { hasDependsOnLine, parseDependsOn } from './depends-on-parser.mjs'

export const CHECK_IDS = ['board-state', 'labels', 'depends-on', 'dod', 'comments-complete', 'commit-refs', 'path-refs', 'symbol-refs', 'ownership']
export const done = (result, reason, evidence = []) => ({ status: 'done', result, reason, evidence })
export const unavailable = (reason, status = 'impossible') => ({ status, result: null, reason, evidence: [] })
export const errorText = (error) => error instanceof Error ? error.message : String(error)

function boardState(card) {
  if (typeof card.list !== 'string' || !card.list.trim()) return unavailable('no list name')
  if (['Done', 'NotDoing'].includes(card.list)) return done('fail', 'closed on the board', [card.list])
  if (['In Progress', 'Blocked'].includes(card.list)) return done('warn', 'owned or blocked: judge ownership', [card.list])
  return done('pass', `list: ${card.list}`, [card.list])
}

const LABEL_GROUPS = { priority: ['P0', 'P1', 'P2'], type: ['feature', 'chore', 'bug', 'research'], effort: ['effort:S', 'effort:M', 'effort:L'] }
function labels(card) {
  const problems = []
  for (const [group, names] of Object.entries(LABEL_GROUPS)) {
    const found = card.labels.filter((label) => names.includes(label))
    if (found.length === 0) problems.push(`${group}: missing`)
    else if (found.length !== 1) problems.push(`${group}: ${found.length} (${found.join(',')})`)
  }
  return done(problems.length ? 'fail' : 'pass', problems.join('; ') || 'one priority, type and effort label', card.labels)
}

function addDependency(id, dependency, unfinished, unknown) {
  if (!dependency || dependency.error) unknown.push(`${id}: unknown` + (dependency?.error ? ` (${dependency.error})` : ''))
  else if (dependency.list !== 'Done') unfinished.push(`${id}: ${dependency.list}`)
}

const DECORATION = /^(?:[`*_>#-]+\s*)+/
const IGNORED_SEGMENT = /^(?:none\b.*|[\s`*_.;:!~]*)$/i

function withoutParentheses(text) {
  let depth = 0, out = ''
  for (const char of text) {
    if (char === '(') depth += 1
    else if (char === ')' && depth > 0) depth -= 1
    else if (depth === 0) out += char
  }
  return out
}

// The shared parser drops comma segments that name no id; a line like `#1234, migration` must not pass.
function unparsedSegments(description) {
  const found = []
  for (const line of String(description).split(/\r?\n/)) {
    const text = line.trim().replace(DECORATION, '')
    if (!/^depends-on:/i.test(text)) continue
    for (const segment of withoutParentheses(text.slice('Depends-on:'.length)).split(',')) {
      const clean = segment.replaceAll(/[`*_]/g, '').trim()
      if (!/\d{4,}/.test(clean) && !IGNORED_SEGMENT.test(clean)) found.push(`unparseable segment: ${clean}`)
    }
  }
  return found
}

function dependencies(card, allCards) {
  if (!hasDependsOnLine(card.description)) return done('fail', 'no Depends-on line')
  const { ids, unparseable } = parseDependsOn(card.description)
  const unfinished = [], unknown = []
  for (const id of ids) {
    const dependency = allCards.get(id)
    addDependency(id, dependency, unfinished, unknown)
  }
  const evidence = [...unfinished, ...unknown, ...unparseable, ...unparsedSegments(card.description)]
  if (unfinished.length || unparseable.length || evidence.length > unknown.length) return done('fail', evidence.join('; '), evidence)
  if (unknown.length) return unavailable(`could not resolve: ${unknown.join('; ')}`)
  return done('pass', 'all dependencies done or none', evidence)
}

function definitionOfDone(card) {
  const text = [card.description, ...card.comments.map((comment) => comment.text)].join('\n')
  const marker = /^(?:(?:Definition of done|Done when|DoD|Acceptance)\b|<!-- done-criteria\b)/i
  const found = text.split(/\r\n|[\r\n\u2028\u2029]/).some((line) => marker.test(line.replace(/^[\s`*_>#-]+/, '')))
  return found ? done('pass', 'explicit definition of done marker') : done('fail', 'no explicit definition of done marker')
}

function commentsComplete(card) {
  const count = new Set(card.comments.map((comment) => comment.id ?? `${comment.createdAt}\0${comment.text}`)).size
  const reason = `read ${count} of ${card.commentsTotal} comments`
  return count === card.commentsTotal ? done('pass', reason) : unavailable(reason, 'not_done')
}

export function boardChecks(card, allCards) {
  return { 'board-state': boardState(card), labels: labels(card), 'depends-on': dependencies(card, allCards),
    dod: definitionOfDone(card), 'comments-complete': commentsComplete(card) }
}
