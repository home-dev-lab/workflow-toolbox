import { argumentsOf, closing } from './source-analysis.mjs'
import { resolveValue } from './value-provenance.mjs'

const brackets = new Set(['(', '[', '{'])

export function expressionEnd(tokens, start) {
  for (let index = start; index < tokens.length; index++) {
    if ([';', ',', ')', ']', '}'].includes(tokens[index].value)) return index
    if (index > start && tokens[index].line > tokens[index - 1].line &&
      !['=>', '=', '.', 'return'].includes(tokens[index - 1].value) &&
      !['.', '?.', '(', '?', ':'].includes(tokens[index].value)) return index
    if (brackets.has(tokens[index].value)) index = closing(tokens, index)
  }
  return tokens.length
}

function scopesIn(tokens) {
  const root = { start: 0, end: Infinity, parent: null, bindings: new Map() }
  const scopes = [root]
  const stack = [root]
  for (let index = 0; index < tokens.length; index++) {
    while (tokens[index].start >= stack.at(-1).end) stack.pop()
    if (tokens[index].value !== '{') continue
    const scope = { start: tokens[index].start, end: tokens[closing(tokens, index)].end,
      parent: stack.at(-1), bindings: new Map() }
    scopes.push(scope); stack.push(scope)
  }
  return scopes
}

export function scopeAt(state, position) {
  return state.scopes.findLast(scope => position >= scope.start && position < scope.end) ?? state.scopes[0]
}

export function bindingAt(state, name, position) {
  for (let scope = scopeAt(state, position); scope; scope = scope.parent) {
    if (scope.bindings.has(name)) return scope.bindings.get(name)
  }
  return null
}

function bind(scope, name, init = [], extra = {}) {
  const binding = { name, init, ...extra }
  scope.bindings.set(name, binding)
  return binding
}

function patternBindings(pattern, init, scope) {
  if (pattern[0]?.value !== '{' && pattern[0]?.value !== '[') {
    if (pattern[0]?.type === 'identifier') return [bind(scope, pattern[0].value, init)]
    return []
  }
  return argumentsOf(pattern, 0).flatMap(part => {
    const colon = part.findIndex(token => token.value === ':')
    const name = part[colon < 0 ? 0 : colon + 1]
    if (name?.type !== 'identifier') return []
    return [bind(scope, name.value, init, { property: part[0].value })]
  })
}

function variableBindings(state) {
  const { tokens } = state
  for (let index = 0; index < tokens.length; index++) {
    if (!['const', 'let', 'var'].includes(tokens[index].value)) continue
    let start = index + 1
    do { start = variableDeclarator(state, start, tokens[index].start) }
    while (tokens[start - 1]?.value === ',')
  }
}

function variableDeclarator(state, start, position) {
  const { tokens } = state
  let equal = brackets.has(tokens[start]?.value) ? closing(tokens, start) + 1 : start + 1
  while (equal < tokens.length && !['=', ';', ',', 'of', 'in'].includes(tokens[equal].value)) {
    if (tokens[equal].line > tokens[equal - 1].line) break
    equal++
  }
  const assigned = tokens[equal]?.value === '='
  const end = assigned ? expressionEnd(tokens, equal + 1) : equal
  patternBindings(tokens.slice(start, equal), assigned ? tokens.slice(equal + 1, end) : [], scopeAt(state, position))
  return end + 1
}

function arrowStart(tokens, index) {
  if (tokens[index - 1]?.type === 'identifier') return index - 1
  for (let start = index - 1; start >= 0; start--) {
    if (tokens[start].value === '(' && closing(tokens, start) < index) return start
    if ([';', '=', '=>', '{', '}'].includes(tokens[start].value)) break
  }
  return -1
}

function functionShape(tokens, index) {
  const arrow = tokens[index].value === '=>'
  const start = arrow ? arrowStart(tokens, index) : index + 2
  if (start < 0) return null
  const parameterEnd = tokens[start]?.value === '(' ? closing(tokens, start) : start
  const body = arrow ? index + 1 : functionBody(tokens, parameterEnd + 1)
  const end = tokens[body]?.value === '{' ? closing(tokens, body) + 1 : expressionEnd(tokens, body)
  return { start, parameterEnd, body, end, arrow }
}

function functionBody(tokens, start) {
  let body = start
  while (body < tokens.length && tokens[body].value !== '{') body++
  return body
}

function registerFunction(state, index, shape) {
  const { tokens } = state
  const { start, parameterEnd, body, end, arrow } = shape
  const scope = tokens[body]?.value === '{' ? scopeAt(state, tokens[body].start) : {
    start: tokens[start].start, end: tokens[end - 1]?.end ?? Infinity,
    parent: scopeAt(state, tokens[index].start), bindings: new Map(),
  }
  if (tokens[body]?.value !== '{') state.scopes.push(scope)
  const parts = tokens[start].value === '(' ? argumentsOf(tokens, start, parameterEnd) : [[tokens[start]]]
  const params = parts.map(part => patternBindings(part, [], scope)[0])
  const fn = { ...shape, params, scope, returns: [], token: tokens[index] }
  if (!arrow) bind(scope.parent, tokens[index + 1].value, [], { fn })
  state.functions.push(fn)
}

function functionsIn(state) {
  const { tokens } = state
  for (let index = 0; index < tokens.length; index++) {
    if (tokens[index].value !== '=>' && !(tokens[index].value === 'function' && tokens[index + 1]?.type === 'identifier')) continue
    const shape = functionShape(tokens, index)
    if (shape) registerFunction(state, index, shape)
  }
  state.scopes.sort((left, right) => left.start - right.start || right.end - left.end)
  for (const fn of state.functions) {
    if (fn.arrow && tokens[fn.body].value !== '{') fn.returns.push(tokens.slice(fn.body, fn.end))
    else collectReturns(fn, state)
  }
}

function collectReturns(fn, state) {
  const { tokens } = state
  for (let index = fn.body + 1; index < fn.end - 1; index++) {
    if (tokens[index].value !== 'return') continue
    if (state.functions.some(other => other.body > fn.body && index >= other.body && index < other.end)) continue
    fn.returns.push(tokens.slice(index + 1, expressionEnd(tokens, index + 1)))
  }
}

export function analyzeBindings(state) {
  state.scopes = scopesIn(state.tokens)
  state.functions = []
  for (const [name, imported] of state.imports) bind(state.scopes[0], name, [], { imported })
  functionsIn(state)
  variableBindings(state)
}

export function calleeBinding(call, state, seen = new Set()) {
  const tokens = state.tokens
  const start = memberStart(tokens, call.index)
  const resolved = resolveValue(tokens.slice(start, call.index + 1), state, seen)
  return { ...resolved, name: resolved.name ?? call.name }
}

export function memberStart(tokens, end) {
  let start = end
  while (start > 1 && ['.', '?.'].includes(tokens[start - 1]?.value)) {
    start -= 2
    if (![']', ')'].includes(tokens[start]?.value)) continue
    const opener = tokens[start].value === ']' ? '[' : '('
    const closingIndex = start
    while (start > 0 && !(tokens[start].value === opener && closing(tokens, start) === closingIndex)) start--
    start--
  }
  return Math.max(0, start)
}
