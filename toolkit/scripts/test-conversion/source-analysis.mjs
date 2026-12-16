import { maskSource, tokenize } from './lexer.mjs'
import { analyzeBindings } from './binding-analysis.mjs'
import { analyzePathFlow, pathOrigin } from './path-flow.mjs'
import { analyzeFixtureContexts } from './fixture-context.mjs'
import { runtimeSource } from './typescript-source.mjs'

export const textOf = tokens => tokens.map(token => token.value).join('')
const openers = new Map([['(', ')'], ['[', ']'], ['{', '}']])

export function closing(tokens, start) {
  const stack = []
  for (let index = start; index < tokens.length; index++) {
    const value = tokens[index].value
    if (openers.has(value)) stack.push(openers.get(value))
    else if (value === stack.at(-1) && stack.pop() && !stack.length) return index
  }
  return tokens.length - 1
}

export function argumentsOf(tokens, start, end = closing(tokens, start)) {
  const args = []
  let begin = start + 1
  for (let index = begin; index < end; index++) {
    if (openers.has(tokens[index].value)) index = closing(tokens, index)
    else if (tokens[index].value === ',') { args.push(tokens.slice(begin, index)); begin = index + 1 }
  }
  if (begin < end) args.push(tokens.slice(begin, end))
  return args
}

function declarationEnd(tokens, start) {
  for (let index = start + 1; index < tokens.length; index++) {
    if (tokens[index].value === ';') return index + 1
    if (tokens[index].line > tokens[index - 1].line) return index
    if (openers.has(tokens[index].value)) index = closing(tokens, index)
  }
  return tokens.length
}

function importBindings(declaration, module, imports) {
  for (let item = 1; item < declaration.length; item++) {
    const token = declaration[item]
    if (token.type !== 'identifier' || ['from', 'as', 'type'].includes(token.value)) continue
    const alias = declaration[item + 1]?.value === 'as' ? declaration[item + 2]?.value : token.value
    imports.set(alias, { module, name: token.value })
    if (declaration[item + 1]?.value === 'as') item += 2
  }
}

function importsIn(tokens) {
  const imports = new Map()
  const ranges = []
  for (let index = 0; index < tokens.length; index++) {
    if (!['import', 'export'].includes(tokens[index].value) || ['(', '.'].includes(tokens[index + 1]?.value)) continue
    if (exportedDeclaration(tokens, index)) continue
    const end = declarationEnd(tokens, index)
    const declaration = tokens.slice(index, end)
    const module = declaration.findLast(token => token.type === 'literal')?.value.slice(1, -1)
    if (!module) continue
    ranges.push({ start: tokens[index].start, end: tokens[end - 1].end })
    importBindings(declaration, module, imports)
    index = end - 1
  }
  return { imports, ranges }
}

function exportedDeclaration(tokens, index) {
  return tokens[index].value === 'export' && !['{', '*'].includes(tokens[index + 1]?.value)
}

function sandboxRange(tokens, index, ranges) {
  if (tokens[index].value === 'moduleSandbox' && tokens[index + 1]?.value === '(') {
    const doubles = argumentsOf(tokens, index + 1)[0]
    if (doubles?.length) ranges.push({ start: doubles[0].start, end: doubles.at(-1).end })
  }
}

function mockRange(args, prefix, modules, ranges) {
  if (args[0]?.[0]?.type === 'literal') modules.add(args[0][0].value.slice(1, -1))
  const factory = prefix.endsWith('hoisted') ? args[0] : args[1]
  if (factory?.length) ranges.push({ start: factory[0].start, end: factory.at(-1).end })
}

function doubleRanges(tokens) {
  const ranges = []
  const modules = new Set()
  for (let index = 0; index < tokens.length; index++) {
    sandboxRange(tokens, index, ranges)
    const prefix = textOf(tokens.slice(index, index + 3))
    if (!['vi.mock', 'vi.doMock', 'vi.hoisted', 'jest.mock', 'jest.doMock'].includes(prefix)) continue
    if (tokens[index + 3]?.value !== '(') continue
    const end = closing(tokens, index + 3)
    const args = argumentsOf(tokens, index + 3, end)
    mockRange(args, prefix, modules, ranges)
  }
  return { ranges, modules }
}

function constantsIn(tokens) {
  const constants = new Map()
  for (let index = 0; index < tokens.length; index++) {
    if (tokens[index].value !== 'const' || tokens[index + 1]?.type !== 'identifier') continue
    const end = declarationEnd(tokens, index)
    const declaration = tokens.slice(index + 2, end)
    const equal = declaration.findIndex(token => token.value === '=')
    if (equal >= 0) constants.set(tokens[index + 1].value, declaration.slice(equal + 1).filter(token => token.value !== ';'))
  }
  return constants
}

function controlledDeclaration(declaration, controlled) {
  const text = textOf(declaration)
  const assignment = declaration.findIndex(item => item.value === '=')
  const memory = /=memoryFiles\(/.test(text)
  const destructured = declaration[1]?.value === '{' && controlled.has(declaration[assignment + 1]?.value)
  if (memory || destructured) {
    for (const token of declaration.slice(1, assignment)) {
      if (token.type === 'identifier') controlled.add(token.value)
    }
  }
}

function controlledBindings(tokens, imports, modules) {
  const controlled = new Set()
  for (const [name, binding] of imports) {
    if (modules.has(binding.module)) controlled.add(name)
  }
  for (let index = 0; index < tokens.length; index++) {
    if (tokens[index].value === 'const') controlledDeclaration(tokens.slice(index, declarationEnd(tokens, index)), controlled)
  }
  return controlled
}

export function analyzeSource(source, options = {}) {
  const executable = runtimeSource(source)
  const allTokens = tokenize(executable)
  const tokens = allTokens.filter(token => token.type !== 'comment' && token.type !== 'regex')
  const imported = importsIn(tokens)
  const doubles = doubleRanges(tokens)
  const ranges = [...imported.ranges, ...doubles.ranges]
  const active = tokens.filter(token => !ranges.some(range => token.start >= range.start && token.start < range.end))
  const constants = constantsIn(active)
  const controlled = controlledBindings(active, imported.imports, doubles.modules)
  const state = { source, tokens: active, imports: imported.imports, constants, controlled,
    masked: maskSource(executable, allTokens, ranges), ranges, ...options }
  analyzeBindings(state)
  if (options.summary) return state
  analyzeFixtureContexts(state)
  analyzePathFlow(state)
  return state
}

function callOrigin(args, name, state, seen) {
  if (/^(?:mkdtemp|mkdtempSync|tmpdir)$/.test(name)) return 'temp'
  if (name === 'URL') {
    if (/^['"`](?:[a-z]+:|\/\/)/i.test(textOf(args[0] ?? []))) return 'unknown'
    return originOf(args[1] ?? [], state, seen)
  }
  if (!['join', 'resolve', 'dirname', 'fileURLToPath'].includes(name)) return 'unknown'
  const root = originOf(args[0] ?? [], state, seen)
  const resets = args.slice(1).some(arg => arg[0]?.type === 'literal' && /^['"`]\//.test(arg[0].value))
  return resets ? 'unknown' : root
}

function expressionOrigin(tokens, state, seen) {
  const start = tokens.findIndex(token => token.value === '(')
  if (start < 1 || closing(tokens, start) !== tokens.length - 1) return 'unknown'
  const name = tokens[start - 1].value
  const binding = state.imports.get(name)
  return callOrigin(argumentsOf(tokens, start), binding?.name ?? name, state, seen)
}

function referencedOrigin(tokens, state, seen, text) {
  if (tokens.length === 1 && state.constants.has(text) && !seen.has(text)) {
    return originOf(state.constants.get(text), state, new Set([...seen, text]))
  }
  const fallback = tokens.findIndex(token => token.value === '??')
  if (fallback >= 0 && state.controlled.has('process') && text.startsWith('process.env.')) {
    return originOf(tokens.slice(fallback + 1), state, seen)
  }
  return expressionOrigin(tokens, state, seen)
}

export function originOf(tokens, state, seen = new Set()) {
  if (state.pathValues) return pathOrigin(tokens, state)
  if (tokens[0]?.value === 'await') return originOf(tokens.slice(1), state, seen)
  const text = textOf(tokens)
  if (['__dirname', 'import.meta.dirname', 'import.meta.url'].includes(text)) return 'repo'
  return referencedOrigin(tokens, state, seen, text)
}

function callRecord(tokens, index, end, state) {
  let root = index
  while (root > 1 && ['.', '?.'].includes(tokens[root - 1]?.value) && tokens[root - 2]?.type === 'identifier') root -= 2
  const receiver = callReceiver(tokens, index, root)
  const name = (receiver ? null : state.imports.get(tokens[index].value)?.name) ?? tokens[index].value
  return { token: tokens[index], name, receiver, args: argumentsOf(tokens, index + 1, end), index, end }
}

function callReceiver(tokens, index, root) {
  if (root < index) return tokens[root].value
  return ['.', '?.'].includes(tokens[index - 1]?.value) ? '<expression>' : null
}

export function callsIn(state) {
  const calls = []
  const { tokens } = state
  for (let index = 0; index < tokens.length - 1; index++) {
    if (tokens[index].type !== 'identifier' || tokens[index + 1].value !== '(') continue
    if (['function', 'new'].includes(tokens[index - 1]?.value) && tokens[index].value !== 'Date') continue
    const end = closing(tokens, index + 1)
    if (tokens[end + 1]?.value === '{') continue // declaration / method, not invocation
    calls.push(callRecord(tokens, index, end, state))
  }
  return calls
}
