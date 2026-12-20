/** Strip heredoc BODIES — never real shell in the segment they sit in, always pure data. */
export function stripHeredocs(cmd) {
  return cmd.replace(
    /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1[\s\S]*?^\s*\2\s*$/gm,
    '<<HEREDOC-BODY-STRIPPED',
  )
}

/** Strip quoted SPANS to empty quotes, so text merely mentioned or echoed stops looking like an instruction. */
export function stripQuotedSpans(cmd) {
  return cmd.replace(/'[^']*'/g, "''").replace(/"(?:[^"\\]|\\.)*"/g, '""')
}

/** Strip heredocs before quotes because a body can contain quotes that would otherwise swallow code. */
export function stripNonCode(cmd) {
  return stripQuotedSpans(stripHeredocs(cmd))
}

// Does a Bash command invoke something, rather than merely mentioning it in prose.
export function stripNonCommandText(command) {
  return stripNonCode(command)
}

function commandHeads(command) {
  return stripNonCommandText(command)
    .split(/&&|\|\||;|\||\n|\(|\{|\$\(/)
    .map((segment) => segment.trim().replace(/^(?:sudo\s+|env\s+|(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+)/, ''))
    .filter(Boolean)
}

export function invokes(command, headRe) {
  return typeof command === 'string' && Boolean(command) && commandHeads(command).some((head) => headRe.test(head))
}

// Literal shell words, not expansion/evaluation. Existing stripping consumers retain their
// original contract; guards needing command position use this scanner instead.
const SHELLS = new Set(['bash', 'sh', 'zsh'])
const WRAPPERS = new Set(['env', 'sudo', 'nice', 'timeout', 'command'])
const ASSIGNMENT = /^[A-Za-z_]\w*=/
const basename = (word) => word?.split('/').at(-1)
const DOUBLE_ESCAPES = new Set(['$', '`', '"', '\\', '\n'])

function flushWords(state) {
  if (state.words.length) state.commands.push(state.words)
  state.words = []
}

function skipHeredocBodies(state) {
  for (const { delimiter, tabs } of state.heredocs.splice(0)) {
    while (state.index < state.text.length) {
      const end = state.text.indexOf('\n', state.index)
      const stop = end < 0 ? state.text.length : end
      const line = state.text.slice(state.index, stop)
      state.index = end < 0 ? stop : stop + 1
      if ((tabs ? line.replace(/^\t+/, '') : line) === delimiter) break
    }
  }
}

function escapedCharacter(state, quote) {
  const next = state.text[state.index + 1]
  if (quote === '"' && !DOUBLE_ESCAPES.has(next)) { state.index++; return '\\' }
  state.index += 2
  return next === '\n' ? '' : next || ''
}

function substitution(state) {
  const backtick = state.text[state.index] === '`'
  state.index += backtick ? 1 : 2
  const nested = scanShell(state.text, state.index, backtick ? '`' : ')', state.depth + 1)
  state.index = nested.index
  state.commands.push(...nested.commands)
  return ''
}

function isSubstitution(state) {
  return state.text[state.index] === '`' || state.text.startsWith('$(', state.index)
}

function quotedWord(state, quote) {
  state.index++
  let value = ''
  while (state.index < state.text.length) {
    const char = state.text[state.index]
    if (char === quote) { state.index++; return value }
    if (quote === "'") { value += char; state.index++; continue }
    if (char === '\\') value += escapedCharacter(state, quote)
    else if (isSubstitution(state)) value += substitution(state)
    else { value += char; state.index++ }
  }
  throw new Error('unterminated shell quote')
}

function shellWord(state) {
  let word = ''
  while (state.index < state.text.length) {
    const char = state.text[state.index]
    if (state.end && char === state.end) break
    if (/[\s;|&()<>]/.test(char)) break
    if (char === '\\') word += escapedCharacter(state)
    else if (char === "'" || char === '"') word += quotedWord(state, char)
    else if (isSubstitution(state)) word += substitution(state)
    else { word += char; state.index++ }
  }
  return word
}

function redirect(state) {
  const operator = /^(?:\d*)(<<<|<<-|<<|>>|<>|>&|<&|>|<)/.exec(state.text.slice(state.index))[1]
  state.index += /^(?:\d*)(?:<<<|<<-|<<|>>|<>|>&|<&|>|<)/.exec(state.text.slice(state.index))[0].length
  while (/[\t ]/.test(state.text[state.index] || '\n')) state.index++
  const delimiter = shellWord(state)
  if (operator === '<<' || operator === '<<-') state.heredocs.push({ delimiter, tabs: operator === '<<-' })
}

function scanStep(state) {
  const char = state.text[state.index]
  if (char === '\n') {
    flushWords(state); state.index++; skipHeredocBodies(state); return
  }
  if (/\s/.test(char)) { state.index++; return }
  if (char === '#') {
    const end = state.text.indexOf('\n', state.index)
    state.index = end < 0 ? state.text.length : end
    return
  }
  if (/^\d*[<>]/.test(state.text.slice(state.index))) { redirect(state); return }
  if (/[;|&()]/.test(char)) { flushWords(state); state.index++; return }
  state.words.push(shellWord(state))
}

function scanShell(text, index = 0, end = '', depth = 0) {
  if (depth > 24) throw new Error('shell nesting limit exceeded')
  const state = { text, index, depth, end, commands: [], words: [], heredocs: [] }
  while (state.index < text.length) {
    if (end && text[state.index] === end) { state.index++; flushWords(state); return state }
    scanStep(state)
  }
  if (end) throw new Error('unterminated shell substitution')
  flushWords(state)
  return state
}

const WRAPPER_VALUES = {
  env: new Set(['-u', '--unset', '-C', '--chdir']),
  sudo: new Set(['-u', '-g', '-h', '-p', '-C', '-T', '-r', '-t', '--user', '--group', '--host']),
  nice: new Set(['-n', '--adjustment']),
  timeout: new Set(['-s', '--signal', '-k', '--kill-after']),
  command: new Set(),
}

function afterWrapper(words, index) {
  const wrapper = basename(words[index++])
  if (wrapper === 'command' && /^-[vV]+$/.test(words[index] || '')) return words.length
  while (words[index]?.startsWith('-')) {
    const option = words[index++]
    if (option === '--') break
    if (WRAPPER_VALUES[wrapper].has(option)) index++
  }
  return wrapper === 'timeout' ? index + 1 : index
}

function unwrapCommand(words) {
  let index = 0
  while (index < words.length) {
    if (ASSIGNMENT.test(words[index])) { index++; continue }
    if (!WRAPPERS.has(basename(words[index]))) break
    index = afterWrapper(words, index)
  }
  return words.slice(index)
}

function innerShell(words) {
  if (!SHELLS.has(basename(words[0]))) return null
  for (let index = 1; index < words.length; index++) {
    const option = words[index]
    if (!option.startsWith('-') || option === '--') return null
    if (/^-[^-]*c/.test(option)) return words[index + 1] ?? null
  }
  return null
}

/** Return simple command argv arrays, including substitutions and explicit shell -c bodies.
 * Quoted arguments remain ONE word; no search ever treats their contents as command heads.
 * Heredoc bodies are intentionally data, including expansion-bearing unquoted bodies.
 */
export function simpleCommands(command, depth = 0) {
  if (depth > 24) throw new Error('shell nesting limit exceeded')
  const commands = []
  for (const raw of scanShell(String(command), 0, '', depth).commands) {
    const words = unwrapCommand(raw)
    if (!words.length) continue
    commands.push(words)
    const inner = innerShell(words)
    if (inner !== null) commands.push(...simpleCommands(inner, depth + 1))
  }
  return commands
}
