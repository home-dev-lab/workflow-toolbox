import { argumentsOf, closing } from './source-analysis.mjs'
import { bindingAt } from './binding-analysis.mjs'

// Only owned, sealed doubles: similarly named disk-backed helpers are not fixtures.
const fixtureModule = /(?:^|\/)(?:unit-host|hook-unit-host|unit-memory-files|unit-host-clock|memory-files|memory-index|module-sandbox|grounding-unit-fixture|probe-unit-fixture|owned-lane-unit-fixture|fake)\.[cm]?[jt]s$/
const nativeGlobals = new Set(['Date', 'performance', 'process', 'globalThis', 'Atomics', 'setTimeout', 'setInterval'])
const unknown = () => ({ local: true })

function importedValue(imported) {
  return { ...imported, controlled: fixtureModule.test(imported.module), local: false }
}

export function selectValue(base, property, state, seen = new Set()) {
  if (base.properties) return resolveValue(base.properties.get(property) ?? [], state, seen)
  const clock = ['Date', 'performance'].includes(base.name) ? base.name : base.clock
  return { ...base, name: property, clock }
}

function objectValue(tokens) {
  const properties = new Map()
  for (const part of argumentsOf(tokens, 0)) {
    const colon = part[1]?.value === ':'
    const key = part[0]?.value.replace(/^['"]|['"]$/g, '')
    properties.set(key, colon ? part.slice(2) : part.slice(0, 1))
  }
  return { local: true, properties }
}

function bindingValue(binding, state, seen) {
  if (seen.has(binding)) return unknown()
  if (binding.imported) return importedValue(binding.imported)
  if (binding.fn) return { local: true, fn: binding.fn }
  const next = new Set([...seen, binding])
  const fn = state.functions.find(fn => binding.init[0]?.value !== '{' && binding.init.some(token => token.start === fn.token.start))
  const base = fn ? { local: true, fn } : resolveValue(binding.init, state, next)
  return binding.property ? selectValue(base, binding.property, state, next) : base
}

function rootValue(token, state, seen) {
  const binding = bindingAt(state, token.value, token.start)
  if (binding) return bindingValue(binding, state, seen)
  return { name: token.value, local: false, global: nativeGlobals.has(token.value) }
}

function returnValue(base, state, seen) {
  if (base.controlled) return { ...base, local: true }
  if (!base.fn || seen.has(base.fn)) return unknown()
  const returns = base.fn.returns.map(tokens => resolveValue(tokens, state, new Set([...seen, base.fn])))
  if (returns.length === 1) return returns[0]
  return unknown()
}

function requireValue(tokens, index) {
  const module = argumentsOf(tokens, index)[0]?.[0]
  return module?.type === 'literal' ? { module: module.value.slice(1, -1), local: false } : unknown()
}

function memberValue(tokens, base, start, state, seen) {
  for (let index = start; index < tokens.length; index++) {
    const token = tokens[index]
    if (['.', '?.'].includes(token.value)) base = selectValue(base, tokens[++index]?.value, state, seen)
    else if (token.value === '[') {
      base = bracketValue(tokens, index, base, state, seen)
      index = closing(tokens, index)
    } else if (token.value === '(') {
      base = invocationValue(tokens, index, base, state, seen)
      index = closing(tokens, index)
    } else return unknown()
  }
  return base
}

function bracketValue(tokens, index, base, state, seen) {
  const property = tokens[index + 1]?.value.replace(/^['"]|['"]$/g, '')
  return selectValue(base, property, state, seen)
}

function invocationValue(tokens, index, base, state, seen) {
  return tokens[index - 1]?.value === 'require' ? requireValue(tokens, index) : returnValue(base, state, seen)
}

export function resolveValue(tokens, state, seen = new Set()) {
  if (!tokens.length) return unknown()
  if (['await', 'new'].includes(tokens[0].value)) return resolveValue(tokens.slice(1), state, seen)
  if (tokens[0].value === '(') {
    const end = closing(tokens, 0)
    return memberValue(tokens, resolveValue(tokens.slice(1, end), state, seen), end + 1, state, seen)
  }
  if (tokens[0].value === '{') return objectValue(tokens)
  return memberValue(tokens, rootValue(tokens[0], state, seen), 1, state, seen)
}

export function controlledProcess(state, token) {
  return resolveValue([token], state).controlled === true
}

export function fixtureImport(imported) {
  return imported && fixtureModule.test(imported.module)
}
