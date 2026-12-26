import { argumentsOf, callsIn, closing, textOf } from './source-analysis.mjs'
import { bindingAt } from './binding-analysis.mjs'
import { assignmentsIn, isPlaceholder, propagateAssignments, propagateCallbacks, propagateForEach } from './temp-flow.mjs'

const union = sets => new Set(sets.flatMap(set => [...set]))
const value = name => new Set([name])
const pathCalls = new Set(['join', 'resolve', 'dirname', 'fileURLToPath'])
const collections = new Set(['splice', 'slice', 'filter', 'map', 'flatMap', 'concat'])

function grow(state, binding, origins) {
  if (!binding) return
  const previous = state.pathValues.get(binding) ?? new Set()
  for (const origin of origins) {
    if (!previous.has(origin)) state.pathChanged = true
    previous.add(origin)
  }
  state.pathValues.set(binding, previous)
}

function functionFor(tokens, state) {
  const binding = tokens[0] && bindingAt(state, tokens[0].value, tokens[0].start)
  if (binding?.fn) return binding.fn
  const init = binding?.init?.length ? binding.init : tokens
  return state.functions.find(fn => fn.arrow && init.some(token => token.start === fn.token.start))
}

function invoke(fn, args, state) {
  fn.params.forEach((parameter, index) => grow(state, parameter, evaluate(args[index] ?? [], state)))
  return functionResult(fn, state)
}

function functionResult(fn, state) {
  if (state.evaluatingFunctions.has(fn)) return new Set()
  state.evaluatingFunctions.add(fn)
  try { return union(fn.returns.map(tokens => evaluate(tokens, state))) }
  finally { state.evaluatingFunctions.delete(fn) }
}

function callbackResult(tokens, input, state) {
  const fn = functionFor(tokens, state)
  if (!fn) return value('unknown')
  grow(state, fn.params[0], input)
  return functionResult(fn, state)
}

function collectionCall(tokens, start, args, name, state) {
  const input = evaluate(tokens.slice(0, start - 2), state)
  if (name === 'map' || name === 'flatMap') return callbackResult(args[0] ?? [], input, state)
  if (name === 'filter') callbackResult(args[0] ?? [], input, state)
  return name === 'concat' ? union([input, ...args.map(arg => evaluate(arg, state))]) : input
}

function callValue(tokens, start, state) {
  const args = argumentsOf(tokens, start)
  const raw = tokens[start - 1].value
  const binding = bindingAt(state, raw, tokens[start - 1].start)
  const name = binding?.imported?.name ?? raw
  const fn = start === 1 ? functionFor(tokens.slice(0, start), state) : null
  if (fn) return invoke(fn, args, state)
  if (importedPathCall(start, binding, state)) return importedResult(binding.imported, args, state)
  if (/^(?:mkdtemp|mkdtempSync|tmpdir)$/.test(name)) return value('temp')
  if (collections.has(name)) return collectionCall(tokens, start, args, name, state)
  return builtinValue(args, name, state)
}

function importedPathCall(start, binding, state) {
  return start === 1 && binding?.imported?.module.startsWith('.') && state.resolveImport
}

function importedResult(imported, args, state) {
  state.importedPaths ??= new Map()
  if (!state.importedPaths.has(imported)) state.importedPaths.set(imported, state.resolveImport(imported))
  const target = state.importedPaths.get(imported)
  if (!target) return value('unknown')
  const fn = importedFunction(target, imported.name)
  target.pathValues ??= new Map()
  target.evaluatingFunctions ??= new Set()
  if (!fn || target.evaluatingFunctions.has(fn)) return value('unknown')
  fn.params.forEach((parameter, index) => grow(target, parameter, evaluate(args[index] ?? [], state)))
  return functionResult(fn, target)
}

function importedFunction(state, name) {
  const binding = state.scopes[0].bindings.get(name)
  return binding?.fn ?? functionFor(binding?.init ?? [], state)
}

function builtinValue(args, name, state) {
  if (/^(?:readdir|readdirSync)$/.test(name)) return evaluate(args[0] ?? [], state)
  if (name === 'URL') return urlValue(args, state)
  if (!pathCalls.has(name)) return value('unknown')
  const resets = args.slice(1).some(arg => arg[0]?.type === 'literal' && /^['"`]\//.test(arg[0].value))
  return resets ? value('unknown') : evaluate(args[0] ?? [], state)
}

function urlValue(args, state) {
  if (/^['"`](?:[a-z]+:|\/\/)/i.test(textOf(args[0] ?? []))) return value('unknown')
  return evaluate(args[1] ?? [], state)
}

function referenceValue(tokens, state) {
  const binding = bindingAt(state, tokens[0]?.value, tokens[0]?.start)
  if (!binding) return value('unknown')
  let origins = state.summary ? summaryBinding(binding, state) : state.pathValues.get(binding) ?? new Set()
  for (let index = 1; index < tokens.length; index += 2) {
    if (tokens[index].value !== '.') return value('unknown')
    origins = propertyValue(origins, tokens[index + 1]?.value)
  }
  return origins
}

function summaryBinding(binding, state) {
  if (!binding.init.length) return state.pathValues.get(binding) ?? new Set()
  state.evaluatingBindings ??= new Set()
  if (state.evaluatingBindings.has(binding)) return value('unknown')
  state.evaluatingBindings.add(binding)
  try {
    const origins = evaluate(binding.init, state)
    return binding.property ? propertyValue(origins, binding.property) : origins
  } finally { state.evaluatingBindings.delete(binding) }
}

function propertyValue(origins, property) {
  const prefix = `@${property}/`
  return union([...origins].map(origin => {
    if (origin.startsWith(prefix)) return value(origin.slice(prefix.length))
    return origin.startsWith('@') ? new Set() : value('unknown')
  }))
}

function objectValue(tokens, state) {
  return union(argumentsOf(tokens, 0).map(part => {
    const property = part[0]?.value
    const expression = part[1]?.value === ':' ? part.slice(2) : part
    return new Set([...evaluate(expression, state)].map(origin => `@${property}/${origin}`))
  }))
}

function evaluate(tokens, state) {
  if (!tokens.length || isPlaceholder(tokens)) return new Set()
  if (tokens[0].value === 'await' || tokens[0].value === 'new') return evaluate(tokens.slice(1), state)
  const text = textOf(tokens)
  if (['__dirname', 'import.meta.dirname', 'import.meta.url'].includes(text)) return value('repo')
  if (wrappedExpression(tokens)) return wrappedValue(tokens, state)
  return expressionValue(tokens, state, text)
}

function wrappedExpression(tokens) {
  return ['(', '[', '{'].includes(tokens[0].value) && closing(tokens, 0) === tokens.length - 1
}

function wrappedValue(tokens, state) {
  if (tokens[0].value === '(') return evaluate(tokens.slice(1, -1), state)
  if (tokens[0].value === '[') return union(argumentsOf(tokens, 0).map(arg => evaluate(arg, state)))
  return objectValue(tokens, state)
}

function expressionValue(tokens, state) {
  const conditional = conditionalParts(tokens)
  if (conditional) return union(conditional.map(part => evaluate(part, state)))
  const fallback = topLevelFallback(tokens)
  if (fallback >= 0) {
    const left = tokens.slice(0, fallback)
    return union([evaluate(left, state), evaluate(tokens.slice(fallback + 1), state)])
  }
  const start = finalCall(tokens)
  if (start >= 1) return callValue(tokens, start, state)
  return referenceValue(tokens, state)
}

function conditionalParts(tokens) {
  let question = -1
  let depth = 0
  for (let index = 0; index < tokens.length; index++) {
    const name = tokens[index].value
    if (['(', '[', '{'].includes(name)) { index = closing(tokens, index); continue }
    if (name === '?') { if (question < 0) question = index; depth++ }
    if (name === ':' && question >= 0 && --depth === 0) return [tokens.slice(question + 1, index), tokens.slice(index + 1)]
  }
  return null
}

function topLevelFallback(tokens) {
  for (let index = 0; index < tokens.length; index++) {
    if (['(', '[', '{'].includes(tokens[index].value)) index = closing(tokens, index)
    else if (['||', '??'].includes(tokens[index].value)) return index
  }
  return -1
}

function finalCall(tokens) {
  for (let index = 0; index < tokens.length; index++) {
    if (tokens[index].value !== '(') continue
    const end = closing(tokens, index)
    if (end === tokens.length - 1) return index
    index = end
  }
  return -1
}

function propagateLoops(state) {
  const { tokens } = state
  for (let index = 0; index < tokens.length; index++) {
    if (tokens[index].value !== 'for' || tokens[index + 1]?.value !== '(') continue
    const end = closing(tokens, index + 1)
    const of = tokens.slice(index + 2, end).findIndex(token => token.value === 'of') + index + 2
    if (tokens[of]?.value !== 'of') continue
    const target = tokens[index + 3]
    const body = tokens[end + 1]
    const binding = bindingAt(state, target.value, body.start)
    grow(state, binding, evaluate(tokens.slice(of + 1, end), state))
  }
}

function propagateCalls(state, calls) {
  for (const call of calls) {
    if (!call.receiver) {
      const fn = functionFor([call.token], state)
      if (fn) {
        invoke(fn, call.args, state)
        propagateCallbacks(state, call, fn, calls, { evaluate, grow })
      }
    }
    propagateForEach(state, call, { evaluate, callbackResult })
    if (call.name === 'push' && call.receiver) {
      const target = bindingAt(state, call.receiver, call.token.start)
      grow(state, target, union(call.args.map(arg => evaluate(arg, state))))
    }
    if (collections.has(call.name)) {
      let start = call.index - 2
      while (start > 0 && !['=', 'return', ';', '{', '}'].includes(state.tokens[start - 1].value) &&
        state.tokens[start - 1].line === state.tokens[start].line) start--
      evaluate(state.tokens.slice(start, call.end + 1), state)
    }
  }
}

export function analyzePathFlow(state) {
  state.pathValues = new Map()
  state.evaluatingFunctions = new Set()
  settlePathFlow(state)
}

function settlePathFlow(state) {
  if (state.settlingPaths) return
  state.settlingPaths = true
  try { propagatePaths(state) }
  finally { state.settlingPaths = false }
}

function propagatePaths(state) {
  const calls = callsIn(state)
  const assignments = assignmentsIn(state)
  const bindings = state.scopes.flatMap(scope => [...scope.bindings.values()])
  for (let round = 0; round <= bindings.length; round++) {
    state.pathChanged = false
    for (const binding of bindings) {
      if (!binding.init.length || binding.init.some(token => token.value === '=>')) continue
      const origins = evaluate(binding.init, state)
      grow(state, binding, binding.property ? propertyValue(origins, binding.property) : origins)
    }
    propagateAssignments(state, assignments, { evaluate, grow })
    propagateCalls(state, calls)
    propagateLoops(state)
    if (!state.pathChanged) break
  }
}

export function pathOrigin(tokens, state) {
  const origins = evaluate(tokens, state)
  if (!origins.size || [...origins].some(origin => !['repo', 'temp'].includes(origin))) return 'unknown'
  return origins.size === 1 ? [...origins][0] : 'safe'
}
