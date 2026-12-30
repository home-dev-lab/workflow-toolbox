import { posix } from 'node:path'

const OLD = /\b(npm|pnpm|yarn)\s+publish\b/

// A flag takes the next word when it is in the manager's list of flags with a value. Any other flag
// may take it too, except when that word is a command name: `--silent help publish` is a lookup.
const VALUE_OPTIONS = {
  npm: new Set(['-w', '--workspace', '--prefix', '-C', '--tag', '--access', '--otp',
    '--provenance-file', '--registry', '--userconfig', '--cache', '--loglevel']),
  pnpm: new Set(['--filter', '-F', '--filter-prod', '--changed-files-ignore-pattern', '--test-pattern',
    '-C', '--dir', '--prefix', '--loglevel', '--tag', '--access', '--otp', '--publish-branch',
    '--registry', '--reporter']),
  yarn: new Set(['--cwd']),
}

// On/off flags: they never take the next word, so `pnpm -r build publish` runs the script `build`.
const SWITCHES = new Set(['-r', '--recursive', '-s', '--silent', '--json'])

function flagMode(manager, flag) {
  if (VALUE_OPTIONS[manager].has(flag)) return 'value'
  return SWITCHES.has(flag) ? 'command' : 'maybe'
}

const COMMANDS = new Set(('access add adduser approve-builds audit bugs cache ci completion config create ' +
  'dedupe deprecate diff dist-tag dlx docs doctor edit exec explain explore find-dupes fund get help ' +
  'help-search hook i info init install install-test licenses link ll login logout ls org outdated ' +
  'owner pack patch ping pkg prefix profile prune query rebuild remove repo restart rm root run ' +
  'run-script sbom search set show shrinkwrap star stars start stop store team test token uninstall ' +
  'unpublish unstar up update v version view whoami why').split(' '))

const TRAILING = new Set(['"', "'", ')', ';', '&'])
const CLOSERS = new Set([')', ';', '&'])

// A loop, not an end-anchored expression: that one is quadratic on a long run inside a word.
function trimTail(word, tail, onStep) {
  let end = word.length
  while (end > 0 && tail.has(word[end - 1])) {
    end -= 1
    onStep()
  }
  return word.slice(0, end)
}

function takeValue(state, value, onStep) {
  const quote = value[0] === '"' || value[0] === "'" ? value[0] : ''
  const closed = !quote || (value.length > 1 && trimTail(value, CLOSERS, onStep).endsWith(quote))
  if (!closed) return { ...state, mode: 'quoted', value }
  return { ...state, mode: 'command' }
}

// A quoted value with spaces reaches us as several words: join them until the quote closes.
function takeQuoted(state, raw, onStep) {
  const value = `${state.value} ${raw}`
  if (!trimTail(raw, CLOSERS, onStep).endsWith(state.value[0])) return { ...state, value }
  return takeValue(state, value, onStep)
}

function afterFlag(state, { raw, text }, onStep) {
  const equals = text.indexOf('=')
  if (equals !== -1) return takeValue(state, raw.slice(equals + 1), onStep)
  const mode = flagMode(state.manager, text)
  return { ...state, mode }
}

function commandWord(state, word, onStep) {
  if (word.text === 'publish') return [{ ...state, hit: true }]
  return word.text.startsWith('-') ? [afterFlag(state, word, onStep)] : []
}

function advance(state, word, onStep) {
  if (state.mode === 'quoted') return [takeQuoted(state, word.raw, onStep)]
  if (state.mode === 'value') return [takeValue(state, word.raw, onStep)]
  if (state.mode === 'command') return commandWord(state, word, onStep)
  const asCommand = commandWord({ ...state, mode: 'command' }, word, onStep)
  return COMMANDS.has(word.text) ? asCommand : [...asCommand, takeValue(state, word.raw, onStep)]
}

/** The manager a word names, bare or as a path (`/usr/local/bin/pnpm`); null for any other word. */
function managerOf(text) {
  const bare = text.replace(/^["'(]+/, '')
  const name = posix.basename(bare)
  return Object.hasOwn(VALUE_OPTIONS, name) ? name : null
}

// The states alive after one word. Equal states merge, so their number stays bounded.
function nextStates(states, word, onStep) {
  const next = new Map()
  for (const state of states) {
    onStep()
    for (const s of advance(state, word, onStep)) next.set(s.hit ? 'hit' : `${s.manager}|${s.mode}|${s.value?.[0]}`, s)
  }
  const manager = managerOf(word.text)
  if (manager) next.set(`new|${manager}`, { manager, mode: 'command' })
  return next
}

// One pass over the words, never a rescan. `onStep` counts the work done, for the tests.
function publishInWords(text, onStep) {
  let states = []
  for (const raw of text.split(/\s+/)) {
    onStep()
    const next = nextStates(states, { raw, text: trimTail(raw, TRAILING, onStep) }, onStep)
    if (next.has('hit')) return next.get('hit')
    states = [...next.values()]
  }
  return null
}

/** Classify one already split, quote/heredoc-stripped command segment. */
export function isPublishCommand(text, onStep = () => {}) {
  if (!text.includes('publish')) return false
  return publishInWords(text, onStep) !== null || OLD.test(text)
}
