import { bindingAt, expressionEnd } from './binding-analysis.mjs'

// Flow-insensitive extensions of path-flow: a temp directory reaching a write through a `let`
// reassignment, an object property assignment or a callback parameter. Every assignment adds
// its origin to the target, so one real-path assignment anywhere keeps the target `unknown`.

const blockOpeners = new Set([')', '=>', 'else', 'try', 'finally', 'do', ';', '}'])
const placeholders = new Set(['null', 'undefined'])

function statementStart(tokens, index) {
  const previous = tokens[index - 1]
  if (!previous || tokens[index].line > previous.line) return true
  if ([';', '}', ')'].includes(previous.value)) return true
  return previous.value === '{' && blockOpeners.has(tokens[index - 2]?.value)
}

function targetEnd(tokens, index) {
  let end = index
  while (tokens[end + 1]?.value === '.' && tokens[end + 2]?.type === 'identifier') end += 2
  return end
}

function assignmentAt(state, index) {
  const { tokens } = state
  if (tokens[index].type !== 'identifier' || !statementStart(tokens, index)) return null
  const end = targetEnd(tokens, index)
  if (tokens[end + 1]?.value !== '=') return null
  const binding = bindingAt(state, tokens[index].value, tokens[index].start)
  if (!binding) return null
  const properties = tokens.slice(index + 1, end + 1).filter(token => token.value !== '.').map(token => token.value)
  return { binding, properties, rhs: tokens.slice(end + 2, expressionEnd(tokens, end + 2)) }
}

export function assignmentsIn(state) {
  const found = []
  for (let index = 0; index < state.tokens.length; index++) {
    const assignment = assignmentAt(state, index)
    if (assignment) found.push(assignment)
  }
  return found
}

export function isPlaceholder(rhs) {
  if (rhs.length !== 1) return false
  return placeholders.has(rhs[0].value) || /^(['"`])\1$/.test(rhs[0].value)
}

export function propagateAssignments(state, assignments, { evaluate, grow }) {
  for (const { binding, properties, rhs } of assignments) {
    let origins = evaluate(rhs, state)
    for (const property of [...properties].reverse()) origins = new Set([...origins].map(origin => `@${property}/${origin}`))
    grow(state, binding, origins)
  }
}

function callbackFor(tokens, state) {
  if (tokens.length === 1) {
    const binding = bindingAt(state, tokens[0].value, tokens[0].start)
    if (binding?.fn) return binding.fn
  }
  return state.functions.find(fn => fn.arrow && tokens.some(token => token.start === fn.token.start))
}

function innerCalls(fn, parameter, calls) {
  return calls.filter(call => !call.receiver && call.name === parameter.name &&
    call.index >= fn.body && call.index < fn.end)
}

// `host(cb)`: where host's body calls its k-th parameter with arguments, cb's parameters take those origins.
export function propagateCallbacks(state, call, host, calls, { evaluate, grow }) {
  call.args.forEach((arg, index) => {
    const parameter = host.params[index]
    const callback = parameter && callbackFor(arg, state)
    if (!callback || callback === host) return
    for (const inner of innerCalls(host, parameter, calls)) {
      callback.params.forEach((target, position) => grow(state, target, evaluate(inner.args[position] ?? [], state)))
    }
  })
}

// `list.forEach(cb)`: cb's first parameter takes the origins of the list's elements.
export function propagateForEach(state, call, { evaluate, callbackResult }) {
  if (call.name !== 'forEach' || !call.receiver || call.receiver === '<expression>') return
  let start = call.index - 2
  while (state.tokens[start - 1]?.value === '.' && state.tokens[start - 2]?.type === 'identifier') start -= 2
  callbackResult(call.args[0] ?? [], evaluate(state.tokens.slice(start, call.index - 1), state), state)
}
