import { callsIn, originOf, textOf } from './source-analysis.mjs'
import { calleeBinding, memberStart } from './binding-analysis.mjs'
import { controlledProcess, resolveValue } from './value-provenance.mjs'
import { inFixtureContext } from './fixture-context.mjs'
import { controlAt, fakeClockAt, vitestControls } from './vitest-context.mjs'

const children = new Set(['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork', 'execa',
  'runAdmissionSelftest', 'runQualityFixture', 'runCli', 'producerCompletion', 'journalFamilyFixture', 'boundedHookSpawn'])
const reads = new Set(['readFileSync', 'readFile', 'readdirSync', 'readdir', 'existsSync', 'statSync', 'stat', 'lstatSync', 'accessSync', 'access', 'realpathSync', 'realpath'])
const writes = new Set(['writeFileSync', 'writeFile', 'appendFileSync', 'appendFile', 'mkdirSync', 'mkdir', 'unlinkSync', 'unlink', 'rmSync', 'rm', 'rmdirSync', 'rmdir', 'copyFileSync', 'copyFile', 'cpSync', 'cp', 'renameSync', 'rename'])
const timers = new Set(['setTimeout', 'setInterval', 'sleep', 'delay'])
const sockets = new Set(['createServer', 'createConnection', 'listen', 'connect', 'fetch', 'fetchProxyUsage', 'WebSocket'])

function isControlled(call, state) {
  const local = call.receiver ?? call.token.value
  return state.controlled.has(local)
}

function filesystemReceiver(call, state) {
  // An explicit non-fs receiver is not Node filesystem IO (e.g. response.writeFile).
  if (call.binding.module) return /^(?:node:)?fs(?:\/promises)?$/.test(call.binding.module) || call.binding.module.startsWith('.')
  const binding = state.imports.get(call.receiver ?? call.token.value)
  if (call.receiver && binding && !/^(?:node:)?fs(?:\/promises)?$/.test(binding.module)) return false
  if (call.receiver && !binding && call.receiver !== 'fs') return false
  return true
}

function temporaryDestination(call, state) {
  return !/^(?:copyFile|cp|rename)/.test(call.name) || originOf(call.args[1] ?? [], state) === 'temp'
}

function deterministicWrite(call, state, origin) {
  if (writes.has(call.name) && origin === 'temp') {
    if (temporaryDestination(call, state)) return true
  }
  // Copying committed input into a temp fixture is also deterministic.
  if (/^(?:copyFile|cp)/.test(call.name) && origin === 'repo' && originOf(call.args[1] ?? [], state) === 'temp') return true
  return false
}

function filesystem(call, state, add) {
  if (!reads.has(call.name) && !writes.has(call.name)) return
  if (!filesystemReceiver(call, state)) return
  const origin = originOf(call.args[0] ?? [], state)
  if (reads.has(call.name) && ['repo', 'temp', 'safe'].includes(origin)) return
  if (deterministicWrite(call, state, origin)) return
  add('filesystem-outside-temp', call.token.line)
}

function clock(call, state, add) {
  const { name, receiver, args } = call
  if (timers.has(name)) {
    if (fakeClockAt(state, call)) return
    add('wall-clock', call.token.line)
    if (name !== 'setInterval' && args.some(arg => arg.some(token => token.type === 'number' || /^(?:ms|\w+Ms)$/.test(token.value)))) add('fixed-wait', call.token.line)
  }
  if (name === 'wait' && receiver === 'Atomics') { add('wall-clock', call.token.line); add('fixed-wait', call.token.line) }
  clockReading(call, state, add)
}

function clockReading(call, state, add) {
  const { name, receiver, args, token, binding } = call
  if (name === 'now' && ['Date', 'performance'].includes(binding.clock ?? receiver) && !fakeClockAt(state, call)) add('wall-clock', token.line)
  if (name === 'Date' && !args.length && !fakeClockAt(state, call)) add('wall-clock', token.line)
}

function network(call, add) {
  if (!sockets.has(call.name)) return
  if (call.name === 'connect' && call.binding.module?.startsWith('.')) return
  add('network', call.token.line)
}

function childCommand(command, call, add) {
  if (command?.type === 'literal') {
    const binary = command.value.slice(1, -1).trim().split(/\s/)[0]
    if (binary === 'git') add('git-repo', call.token.line)
    if (binary && binary !== 'node' && !/^\.?[\/]/.test(binary)) add('external-binary', call.token.line)
  }
}

function child(call, state, add) {
  if (!children.has(call.name)) return
  if (call.receiver && !/^(?:node:)?child_process$/.test(call.binding.module ?? '')) return
  add('child-process', call.token.line)
  const command = call.args[0]?.[0]
  childCommand(command, call, add)
  if (call.args.some(arg => ambientEnvironment(arg, state))) add('real-home-env', call.token.line)
}

function ambientEnvironment(tokens, state, seen = new Set()) {
  if (tokens.some((token, index) => textOf(tokens.slice(index, index + 3)) === 'process.env' &&
    !controlledProcess(state, token) && !inFixtureContext(state, token))) return true
  return tokens.some(token => {
    if (!state.constants.has(token.value) || seen.has(token.value)) return false
    return ambientEnvironment(state.constants.get(token.value), state, new Set([...seen, token.value]))
  })
}

function envReferences(state, add) {
  const { tokens } = state
  for (let index = 0; index < tokens.length; index++) {
    if (textOf(tokens.slice(index, index + 3)) !== 'process.env') continue
    if (resolveValue(tokens.slice(memberStart(tokens, index), index + 1), state).controlled) continue
    if (controlledProcess(state, tokens[index]) || inFixtureContext(state, tokens[index])) continue
    const property = tokens[index + 4]?.value.replace(/^['"]|['"]$/g, '') ?? ''
    if (controlAt(state, tokens[index]).env.has(property)) continue
    if (/^(?:HOME|USERPROFILE|XDG(?:_|$))/.test(property)) add('real-home-env', tokens[index].line)
  }
}

export function dependencyHits(state) {
  const hits = new Map()
  const add = (family, line) => {
    if (!hits.has(family)) hits.set(family, new Set())
    hits.get(family).add(line)
  }
  state.calls = callsIn(state)
  state.vitest = vitestControls(state)
  for (const call of state.calls) {
    if (isControlled(call, state)) continue
    const binding = calleeBinding(call, state)
    if (binding.controlled || binding.local) continue
    call.binding = binding
    call.name = binding.name
    network(call, add)
    if (inFixtureContext(state, call.token)) continue
    filesystem(call, state, add)
    clock(call, state, add)
    child(call, state, add)
    if (call.name === 'homedir') add('real-home-env', call.token.line)
  }
  envReferences(state, add)
  return hits
}
