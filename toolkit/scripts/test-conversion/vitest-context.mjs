import ts from 'typescript'

const hooks = new Set(['beforeAll', 'beforeEach', 'afterAll', 'afterEach'])
const tests = new Set(['it', 'test'])
const setup = new Set(['beforeAll', 'beforeEach'])

function callName(node) {
  if (ts.isIdentifier(node)) return node.text
  if (ts.isPropertyAccessExpression(node)) return callName(node.expression)
  if (ts.isCallExpression(node)) return callName(node.expression)
  return ''
}

function callbackRegion(node, parent) {
  const name = callName(node.expression)
  if (!hooks.has(name) && !tests.has(name) && name !== 'describe') return null
  const callback = node.arguments.findLast(arg => ts.isArrowFunction(arg) || ts.isFunctionExpression(arg))
  return callback && { start: callback.getStart(), end: callback.end, name, parent, events: [] }
}

function controlEvent(node, source) {
  const expression = node.expression.getText()
  if (!/^(?:vi|vitest)\.(?:useFakeTimers|useRealTimers|setSystemTime|stubEnv|unstubAllEnvs|spyOn)$/.test(expression)) return null
  if (expression.endsWith('.spyOn') && !/\.mock(?:ReturnValue|Implementation|ResolvedValue)/.test(node.parent?.parent?.getText() ?? '')) return null
  return { position: node.getStart(), action: expression.split('.')[1], args: node.arguments.map(arg => source.slice(arg.getStart(), arg.end)) }
}

function collect(node, region, state) {
  let nested
  if (ts.isCallExpression(node)) {
    nested = callbackRegion(node, region)
    if (nested) state.regions.push(nested)
    const event = controlEvent(node, state.source)
    if (event) region.events.push(event)
  }
  ts.forEachChild(node, child => collect(child, nested ?? region, state))
}

export function vitestControls(state) {
  const root = { start: 0, end: Infinity, name: 'root', events: [] }
  const controls = { regions: [root], source: state.source, env: new Set() }
  collect(ts.createSourceFile('input.ts', state.source, ts.ScriptTarget.Latest, true), root, controls)
  return controls
}

function applyEvent(control, event) {
  if (event.action === 'useFakeTimers') control.fake = fakeTargets(event.args[0])
  if (event.action === 'useRealTimers') { control.fake = false; control.date = false }
  if (event.action === 'spyOn' && event.args[0] === 'Date' && /['"]now['"]/.test(event.args[1])) control.date = true
  if (event.action === 'stubEnv') control.env.add(event.args[0]?.replace(/^['"]|['"]$/g, ''))
  if (event.action === 'unstubAllEnvs') control.env.clear()
}

function fakeTargets(options = '') {
  const selected = options.match(/toFake\s*:\s*\[([^\]]*)\]/)?.[1]
  return selected === undefined ? true : new Set([...selected.matchAll(/['"]([^'"]+)['"]/g)].map(match => match[1]))
}

function inheritedEvents(region, controls, position, descendant) {
  const events = region.events.filter(event => event.position < position)
  const hooks = descendant ? controls.regions.filter(candidate => candidate.parent === region && setup.has(candidate.name)) : []
  return [...events, ...hooks.flatMap(hook => hook.events)]
}

export function controlAt(state, token) {
  const controls = state.vitest
  const region = controls.regions.findLast(region => token.start >= region.start && token.start < region.end)
  const lineage = []
  for (let current = region; current; current = current.parent) lineage.unshift(current)
  const control = { fake: false, date: false, env: new Set() }
  for (const current of lineage) {
    for (const event of inheritedEvents(current, controls, token.start, current !== region)) applyEvent(control, event)
  }
  return control
}

export function fakeClockAt(state, call) {
  const control = controlAt(state, call.token)
  const target = call.binding?.clock ?? call.receiver ?? call.name ?? call.token.value
  const fake = control.fake === true || (control.fake instanceof Set && control.fake.has(target))
  return fake || (control.date && target === 'Date')
}
