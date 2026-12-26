// Lexical offsets are UTF-16 source offsets; lines are one-based.
const identifier = /[\p{ID_Start}_$][\p{ID_Continue}$]*/uy
const number = /(?:\d[\w.]*|\.\d[\w.]*)/y
const operators = /(?:===|!==|=>|\?\?|\?\.|\.\.\.|&&|\|\||==|!=|<=|>=|\+\+|--|\*\*|.)/sy
const expressionPrefix = new Set(['(', '[', '{', '=', ':', ',', ';', '!', '?', '=>', 'return', 'throw', 'case', 'of', 'yield', '&&', '||', '??'])

function quotedEnd(source, start, quote) {
  let index = start + 1
  while (index < source.length) {
    if (source[index] === '\\') index += 2
    else if (source[index++] === quote) return index
  }
  return index
}

function regexEnd(source, start) {
  let index = start + 1
  let bracket = false
  while (index < source.length && !/[\r\n]/.test(source[index])) {
    const char = source[index++]
    if (char === '\\') index++
    else if (char === '[') bracket = true
    else if (char === ']') bracket = false
    else if (char === '/' && !bracket) {
      while (/[a-z]/i.test(source[index] ?? '')) index++
      return index
    }
  }
  return start + 1
}

function matchAt(pattern, source, index) {
  pattern.lastIndex = index
  return pattern.exec(source)?.[0]
}

function plainToken(source, start, previous) {
  if (source[start] === '/' && (!previous || expressionPrefix.has(previous.value))) {
    const end = regexEnd(source, start)
    if (end > start + 1) return { end, type: 'regex' }
  }
  const word = matchAt(identifier, source, start)
  if (word) return { end: start + word.length, type: 'identifier' }
  const digits = matchAt(number, source, start)
  if (digits) return { end: start + digits.length, type: 'number' }
  const operator = matchAt(operators, source, start)
  return { end: start + operator.length, type: 'punctuation' }
}

function opaqueToken(source, start) {
  const pair = source.slice(start, start + 2)
  if (pair === '//') {
    const newline = source.indexOf('\n', start)
    return { end: newline < 0 ? source.length : newline, type: 'comment' }
  }
  if (pair === '/*') {
    const close = source.indexOf('*/', start + 2)
    return { end: close < 0 ? source.length : close + 2, type: 'comment' }
  }
  if (source[start] === '"' || source[start] === "'") {
    return { end: quotedEnd(source, start, source[start]), type: 'literal' }
  }
  return null
}

function pushToken(state, start, end, type) {
  const value = state.source.slice(start, end)
  const token = { start, end, type, value, line: state.line }
  state.tokens.push(token)
  state.line += (value.match(/\n/g) ?? []).length
  if (type !== 'comment') state.previous = token
  state.index = end
}

function templateTokens(state) {
  let start = state.index
  let index = start + 1
  while (index < state.source.length) {
    const char = state.source[index]
    if (char === '\\') { index += 2; continue }
    if (char === '`') { pushToken(state, start, index + 1, 'literal'); return }
    if (state.source.slice(index, index + 2) === '${') {
      pushToken(state, start, index + 2, 'literal')
      scan(state, true)
      start = state.index
      index = start
    } else index++
  }
  pushToken(state, start, index, 'literal')
}

function scanToken(state) {
  const start = state.index
  const char = state.source[start]
  if (/\s/.test(char)) {
    state.line += Number(char === '\n')
    state.index++
    return 0
  }
  if (char === '`') { templateTokens(state); return 0 }
  const next = opaqueToken(state.source, start) ?? plainToken(state.source, start, state.previous)
  pushToken(state, start, next.end, next.type)
  if (next.type !== 'punctuation') return 0
  return Number(char === '{') - Number(char === '}')
}

function scan(state, interpolation = false) {
  let braces = 0
  while (state.index < state.source.length) {
    if (interpolation && state.source[state.index] === '}' && braces === 0) { state.index++; return }
    braces += scanToken(state)
  }
}

export function tokenize(source) {
  const state = { source, index: 0, line: 1, previous: null, tokens: [] }
  scan(state)
  return state.tokens
}

export function maskSource(source, tokens = tokenize(source), ranges = []) {
  const opaque = tokens.filter(token => ['comment', 'literal', 'regex'].includes(token.type))
  const chars = source.split('')
  for (const { start, end } of [...opaque, ...ranges]) {
    for (let index = start; index < end; index++) {
      if (chars[index] !== '\n' && chars[index] !== '\r') chars[index] = ' '
    }
  }
  return chars.join('')
}
