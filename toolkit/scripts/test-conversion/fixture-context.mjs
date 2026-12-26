import { callsIn } from './source-analysis.mjs'
import { resolveValue, fixtureImport } from './value-provenance.mjs'

function ownerOf(state, position) {
  return state.functions.filter(fn => position >= state.tokens[fn.body].start &&
    position < (state.tokens[fn.end - 1]?.end ?? Infinity)).at(-1)
}

function unitCheck(call, state) {
  const imported = state.imports.get(call.token.value)
  return !call.receiver && imported?.name === 'unitCheck' && fixtureImport(imported)
}

function callbackFunctions(call, state) {
  return state.functions.filter(fn => call.args.some(arg => arg.some(token => token.start === fn.token.start)))
}

export function analyzeFixtureContexts(state) {
  const calls = callsIn(state)
  const wrappers = forwardingWrappers(state, calls)
  const controlled = new Set()
  for (const call of calls) {
    const target = resolveValue([call.token], state).fn
    if (unitCheck(call, state) || wrappers.has(target)) {
      for (const fn of callbackFunctions(call, state)) controlled.add(fn)
    }
  }
  propagateContexts(state, calls, controlled)
  state.fixtureFunctions = controlled
}

function forwardingWrappers(state, calls) {
  const wrappers = new Set()
  for (const call of calls.filter(call => unitCheck(call, state))) {
    const argument = call.args[0]
    if (argument?.length !== 1) continue
    for (const fn of state.functions) {
      if (call.index < fn.body || call.index >= fn.end) continue
      if (fn.params.some(parameter => parameter?.name === argument[0].value)) wrappers.add(fn)
    }
  }
  return wrappers
}

function propagateContexts(state, calls, controlled) {
  for (let round = 0; round < state.functions.length; round++) {
    let changed = false
    for (const fn of state.functions) {
      if (controlled.has(fn)) continue
      const callers = calls.filter(call => !call.receiver && resolveValue([call.token], state).fn === fn)
      if (!callers.length || !callers.every(call => controlled.has(ownerOf(state, call.token.start)))) continue
      controlled.add(fn)
      changed = true
    }
    if (!changed) break
  }
}

export function inFixtureContext(state, token) {
  return state.functions.some(fn => state.fixtureFunctions?.has(fn) && token.start >= state.tokens[fn.body].start &&
    token.start < (state.tokens[fn.end - 1]?.end ?? Infinity))
}
