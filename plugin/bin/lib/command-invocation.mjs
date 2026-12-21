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
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh'])
const WRAPPERS = new Set(['env', 'sudo', 'nice', 'timeout', 'command', 'exec', 'nohup', 'xargs'])
const PREFIXES = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!', '{', 'time', 'noglob', 'builtin'])
const ASSIGNMENT = /^[A-Za-z_]\w*=/
export const commandName = (word) => word?.split('/').at(-1)
const DOUBLE_ESCAPES = new Set(['$', '`', '"', '\\', '\n'])

function flushWords(state) {
  if (state.words.length) state.commands.push(state.words)
  const words = unwrapCommand(state.words)
  if (SHELLS.has(commandName(words[0])) && words.length === 1 && state.pipeInput !== null) {
    state.commands.push([words[0], '-c', state.pipeInput])
  }
  state.words = []
}

function heredocBody(state, { delimiter, tabs }) {
  const lines = []
  while (state.index < state.text.length) {
    const end = state.text.indexOf('\n', state.index)
    const stop = end < 0 ? state.text.length : end
    const line = state.text.slice(state.index, stop)
    state.index = end < 0 ? stop : stop + 1
    const value = tabs ? line.replace(/^\t+/, '') : line
    if (value === delimiter) break
    lines.push(value)
  }
  return lines.join('\n')
}

function expansionCommands(text, depth) {
  const state = { text, index: 0, depth, commands: [] }
  while (state.index < text.length) {
    if (text[state.index] === '\\') { state.index += 2; continue }
    if (isSubstitution(state)) substitution(state)
    else state.index++
  }
  return state.commands
}

function skipHeredocBodies(state) {
  for (const spec of state.heredocs.splice(0)) {
    const body = heredocBody(state, spec)
    if (spec.shell) state.commands.push(...simpleCommands(body, state.depth + 1))
    else if (!spec.quoted) state.commands.push(...expansionCommands(body, state.depth + 1))
  }
}

function escapedCharacter(state, quote) {
  const next = state.text[state.index + 1]
  if (quote === '"' && !DOUBLE_ESCAPES.has(next)) { state.index++; return '\\' }
  state.index += 2
  return next === '\n' ? '' : next || ''
}

function substitution(state) {
  if (state.text.startsWith('$((', state.index)) return arithmetic(state, 3)
  const backtick = state.text[state.index] === '`'
  state.index += backtick ? 1 : 2
  const nested = scanShell(state.text, state.index, backtick ? '`' : ')', state.depth + 1)
  state.index = nested.index
  state.commands.push(...nested.commands)
  return ''
}

function arithmetic(state, prefix = 2) {
  state.index += prefix
  let depth = 2
  while (state.index < state.text.length) {
    const char = state.text[state.index]
    if (isSubstitution(state)) { substitution(state); continue }
    if (char === '(') depth++
    if (char === ')' && --depth === 0) { state.index++; return '' }
    state.index++
  }
  throw new Error('unterminated shell arithmetic')
}

function isSubstitution(state) {
  return state.text[state.index] === '`' || state.text.startsWith('$(', state.index)
}

function quotedWord(state, quote, ansi = false) {
  state.index++
  let value = ''
  while (state.index < state.text.length) {
    const char = state.text[state.index]
    if (char === quote) { state.index++; return value }
    if (quote === "'" && !ansi) { value += char; state.index++; continue }
    if (char === '\\') value += escapedCharacter(state, quote)
    else if (isSubstitution(state)) value += substitution(state)
    else { value += char; state.index++ }
  }
  throw new Error('unterminated shell quote')
}

function wordPart(state) {
  const char = state.text[state.index]
  if (state.text.startsWith("$'", state.index)) { state.index++; return quotedWord(state, "'", true) }
  if (char === '\\') return escapedCharacter(state)
  if (char === "'" || char === '"') return quotedWord(state, char)
  if (isSubstitution(state)) return substitution(state)
  state.index++
  return char
}

function shellWord(state) {
  let word = ''
  while (state.index < state.text.length) {
    const char = state.text[state.index]
    if (state.end && char === state.end) break
    if (/[\s;|&()<>]/.test(char)) break
    word += wordPart(state)
  }
  return word
}

function redirect(state) {
  const match = /^(?:\d*)(<<<|<<-|<<|>>|<>|>&|<&|>\||>|<)/.exec(state.text.slice(state.index))
  const operator = match[1]
  state.index += match[0].length
  while (/[\t ]/.test(state.text[state.index] || '\n')) state.index++
  const start = state.index
  const delimiter = shellWord(state)
  const shell = SHELLS.has(commandName(unwrapCommand(state.words)[0]))
  if (operator === '<<<' && shell) state.commands.push(...simpleCommands(delimiter, state.depth + 1))
  if (operator === '<<' || operator === '<<-') state.heredocs.push({ delimiter,
    tabs: operator === '<<-', shell, quoted: /['"\\]/.test(state.text.slice(start, state.index)) })
}

function arrayAssignment(state) {
  const match = /^[A-Za-z_]\w*=\(/.exec(state.text.slice(state.index))
  if (!match) return false
  state.index += match[0].length
  let depth = 1
  while (state.index < state.text.length && depth) {
    const char = state.text[state.index]
    if (char === '(') { depth++; state.index++ }
    else if (char === ')') { depth--; state.index++ }
    else wordPart(state)
  }
  return true
}

function separator(state, char) {
  const input = state.words[0] === 'echo' ? state.words.slice(1).join(' ') : null
  flushWords(state)
  state.pipeInput = char === '|' && state.text[state.index + 1] !== '|' ? input : null
  state.index++
}

function scanStep(state) {
  const char = state.text[state.index]
  if (char === '\n') {
    flushWords(state); state.index++; skipHeredocBodies(state); return
  }
  if (/\s/.test(char)) { state.index++; return }
  if (state.text.startsWith('\\\n', state.index)) { state.index += 2; return }
  if (char === '#') {
    const end = state.text.indexOf('\n', state.index)
    state.index = end < 0 ? state.text.length : end
    return
  }
  scanCommandStep(state, char)
}

function scanCommandStep(state, char) {
  if (state.text.startsWith('((', state.index)) { arithmetic(state); return }
  if (arrayAssignment(state)) return
  if (/^\d*[<>]/.test(state.text.slice(state.index))) { redirect(state); return }
  if (/[;|&()]/.test(char)) { separator(state, char); return }
  state.words.push(shellWord(state))
}

function scanShell(text, index = 0, end = '', depth = 0) {
  if (depth > 24) throw new Error('shell nesting limit exceeded')
  const state = { text, index, depth, end, commands: [], words: [], heredocs: [], parens: 0, pipeInput: null }
  while (state.index < text.length) {
    if (scanEnd(state)) { state.index++; flushWords(state); return state }
    scanStep(state)
  }
  if (end) throw new Error('unterminated shell substitution')
  flushWords(state)
  return state
}

function scanEnd(state) {
  const char = state.text[state.index]
  if (state.end === ')' && char === '(' && !state.text.startsWith('((', state.index)) state.parens++
  if (!state.end || char !== state.end) return false
  if (!state.parens) return true
  state.parens--
  return false
}

const WRAPPER_VALUES = {
  env: new Set(['-u', '--unset', '-C', '--chdir']),
  sudo: new Set(['-u', '-g', '-h', '-p', '-C', '-T', '-r', '-t', '--user', '--group', '--host']),
  nice: new Set(['-n', '--adjustment']),
  timeout: new Set(['-s', '--signal', '-k', '--kill-after']),
  command: new Set(),
  exec: new Set(['-a']),
  nohup: new Set(),
  xargs: new Set(['-I', '-n', '-P', '-d', '-L', '-s', '-E', '--replace', '--max-args', '--max-procs', '--delimiter']),
}

function wrapperValue(wrapper, option) {
  if (WRAPPER_VALUES[wrapper].has(option)) return true
  return wrapper === 'sudo' && /^-[^-]*[ughpCTrt]$/.test(option)
}

function afterWrapper(words, index) {
  const wrapper = commandName(words[index++])
  while (words[index]?.startsWith('-')) {
    const option = words[index++]
    if (option === '--') break
    if (wrapper === 'command' && /^-[^-]*[vV]/.test(option)) return words.length
    if (wrapperValue(wrapper, option)) index++
  }
  return wrapper === 'timeout' ? index + 1 : index
}

function unwrapCommand(words) {
  let index = 0
  while (index < words.length) {
    if (ASSIGNMENT.test(words[index]) || PREFIXES.has(words[index])) { index++; continue }
    if (!WRAPPERS.has(commandName(words[index]))) break
    if (commandName(words[index]) === 'env' && words[index + 1] === '-S') {
      words = [...words.slice(0, index), ...scanShell(words[index + 2] || '').commands.flat(), ...words.slice(index + 3)]
      continue
    }
    index = afterWrapper(words, index)
  }
  return words.slice(index)
}

function innerShell(words) {
  const name = commandName(words[0])
  if (name === 'eval') return words.slice(1).join(' ')
  if (name === 'watch') return words.slice(afterWatch(words)).join(' ')
  if (!SHELLS.has(name) && name !== 'su') return null
  return shellBody(words)
}

function shellBody(words) {
  for (let index = 1; index < words.length; index++) {
    const option = words[index]
    if (!option.startsWith('-') || option === '--') return null
    if (/^-[^-]*c/.test(option)) return words[index + 1] ?? null
    if (/^-[^-]*[oO]$/.test(option)) index++
  }
  return null
}

function afterWatch(words) {
  let index = 1
  while (words[index]?.startsWith('-')) {
    if (['-n', '--interval', '-t', '--exec'].includes(words[index++]) && words[index - 1] === '-n') index++
  }
  return index
}

/** Return simple command argv arrays, including substitutions and explicit shell -c bodies.
 * Quoted arguments remain ONE word; no search ever treats their contents as command heads.
 * Shell stdin is code; unquoted data heredocs contribute only their substitutions.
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
