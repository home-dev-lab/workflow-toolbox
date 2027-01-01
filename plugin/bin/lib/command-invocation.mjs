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
const WRAPPERS = new Set(['env', 'sudo', 'nice', 'timeout', 'command', 'exec', 'nohup', 'xargs',
  'time', 'setsid', 'stdbuf', 'ionice', 'strace', 'doas', 'busybox'])
const PREFIXES = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!', '{', 'noglob', 'builtin', 'coproc'])
const ASSIGNMENT = /^[A-Za-z_]\w*=/
export const commandName = (word) => word?.split('/').at(-1)
const DOUBLE_ESCAPES = new Set(['$', '`', '"', '\\', '\n'])

function flushWords(state) {
  if (state.words.length) state.commands.push(state.words)
  const words = unwrapCommand(state.words)
  const input = state.wordInput.splice(0)
  if (stdinShell(words)) executeInput(state, words[0], input)
  state.words = []
}

function executeInput(state, shell, input) {
  for (const spec of [...state.pipeHeredocs, ...input]) spec.shell = true
  const texts = [state.pipeInput, ...input.map(({ text }) => text)].filter((text) => typeof text === 'string')
  state.commands.push(...texts.map((text) => [shell, '-c', text]))
}

const STDIN_FILES = new Set(['/dev/stdin', '/dev/fd/0', '/proc/self/fd/0'])

/** Does this shell execute its standard input? A script file or a -c body makes stdin plain data. */
function stdinShell(words) {
  if (!SHELLS.has(commandName(words[0]))) return false
  let index = 1
  while (/^[-+]./.test(words[index])) {
    const option = words[index++]
    if (option === '--') break
    const verdict = stdinOption(option)
    if (verdict !== null) return verdict
    if (shellOptionValue(option)) index++
  }
  return stdinOperand(words[words[index] === '-' ? index + 1 : index])
}

function stdinOperand(word) {
  return word === undefined || STDIN_FILES.has(word)
}

// -c takes its code from the argument, -n executes nothing, -s reads stdin whatever follows.
function stdinOption(word) {
  if (!/^-[^-]/.test(word)) return null
  const letters = word.slice(1).split(/[oO]/)[0]
  if (/[cn]/.test(letters)) return false
  return letters.includes('s') ? true : null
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

function expansionCommands(text, depth, splitSubstitutions) {
  const state = { text, index: 0, depth, commands: [], splitSubstitutions }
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
    if (spec.shell) state.commands.push(...simpleCommands(body, state.depth + 1, state.splitSubstitutions))
    else if (!spec.quoted) state.commands.push(...expansionCommands(body, state.depth + 1, state.splitSubstitutions))
  }
}

function escapedCharacter(state, quote) {
  const next = state.text[state.index + 1]
  if (quote === '"' && !DOUBLE_ESCAPES.has(next)) { state.index++; return '\\' }
  state.index += 2
  return next === '\n' ? '' : next || ''
}

function substitution(state, split = false) {
  if (state.text.startsWith('$((', state.index)) return arithmetic(state, 3)
  const backtick = state.text[state.index] === '`'
  state.index += backtick ? 1 : 2
  const nested = scanShell(state.text, state.index, backtick ? '`' : ')', state.depth + 1, state.splitSubstitutions)
  state.index = nested.index
  state.commands.push(...nested.commands)
  // Preserve unknown expansion provenance without evaluating its output.
  return split && !singleArgumentOutput(nested.commands) ? '$@' : '$()'
}

function singleArgumentOutput(commands) {
  if (commands.length !== 1) return false
  const words = unwrapCommand(commands[0])
  if (commandName(words[0]) === 'printf') {
    return words.length === 3 && words[1] === '%s' && words[2] === '$$'
  }
  if (commandName(words[0]) !== 'pgrep') return false
  return boundedPgrepOutput(words.slice(1))
}

const PGREP_OUTPUT_VALUES = new Set(['--delimiter', '--pid', '--parent', '--pgroup', '--group', '--session',
  '--euid', '--uid', '--terminal', '--older', '--pidfile', '--runstates', '--ns', '--nslist'])

function boundedPgrepOutput(args) {
  const output = { single: false, delimiter: '' }
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (arg === '--' || !arg.startsWith('-')) break
    if (['--newest', '--oldest'].includes(arg)) output.single = true
    if (arg.startsWith('--delimiter=')) output.delimiter = arg.slice(12)
    if (arg === '--delimiter') output.delimiter = args[index + 1]
    if (PGREP_OUTPUT_VALUES.has(arg)) { index++; continue }
    if (pgrepOutputCluster(output, arg, args[index + 1])) index++
  }
  return output.single || output.delimiter === ','
}

function pgrepOutputCluster(output, arg, value) {
  if (!/^-[^-]/.test(arg)) return false
  for (let index = 1; index < arg.length; index++) {
    const flag = arg[index]
    if ('no'.includes(flag)) output.single = true
    if (!'dDPgGsuUtOF'.includes(flag)) continue
    const attached = arg.slice(index + 1)
    if (flag === 'd') output.delimiter = attached || value
    return !attached
  }
  return false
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
  if (isSubstitution(state)) return substitution(state, state.splitSubstitutions)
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
  // Whether the command executes this input is known only once all of its words are read.
  if (operator === '<<<') state.wordInput.push({ text: delimiter })
  if (operator !== '<<' && operator !== '<<-') return
  const spec = { delimiter, tabs: operator === '<<-', shell: false,
    quoted: /['"\\]/.test(state.text.slice(start, state.index)) }
  state.heredocs.push(spec)
  state.wordInput.push(spec)
}

function arrayAssignment(state) {
  const match = /^[A-Za-z_]\w*\+?=\(/.exec(state.text.slice(state.index))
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

function pipeText(words) {
  const name = commandName(words[0])
  if (name === 'echo') return words.slice(/^-[enE]+$/.test(words[1]) ? 2 : 1).join(' ').replace(/\\n/g, '\n')
  if (name !== 'printf' || !words[1]) return null
  let index = 2
  return words[1].replace(/%s/g, () => words[index++] || '').replace(/\\n/g, '\n')
}

function separator(state, char) {
  const input = pipeText(unwrapCommand(state.words))
  flushWords(state)
  const pipe = char === '|' && state.text[state.index + 1] !== '|'
  state.pipeInput = pipe ? input : null
  state.pipeHeredocs = pipe ? [...state.heredocs] : []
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
  appendWord(state)
}

function appendWord(state) {
  const start = state.index
  const word = shellWord(state)
  if (state.splitSubstitutions === 'guard') {
    if (!state.words.sources) Object.defineProperty(state.words, 'sources', { value: [] })
    state.words.sources.push(state.text.slice(start, state.index))
  }
  state.words.push(word)
}

function scanShell(text, index = 0, end = '', depth = 0, splitSubstitutions = false) {
  if (depth > 24) throw new Error('shell nesting limit exceeded')
  const state = { text, index, depth, end, commands: [], words: [], heredocs: [],
    parens: 0, pipeInput: null, pipeHeredocs: [], wordInput: [], splitSubstitutions }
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
  sudo: new Set(['-u', '-g', '-h', '-p', '-C', '-T', '-r', '-t', '-D', '--user', '--group', '--host']),
  nice: new Set(['-n', '--adjustment']),
  timeout: new Set(['-s', '--signal', '-k', '--kill-after']),
  command: new Set(),
  exec: new Set(['-a']),
  nohup: new Set(),
  xargs: new Set(['-I', '-n', '-P', '-d', '-L', '-s', '-E', '-a', '--arg-file', '--replace', '--max-args', '--max-procs', '--delimiter']),
  time: new Set(['-f', '-o', '--format', '--output']),
  setsid: new Set(),
  stdbuf: new Set(['-i', '-o', '-e', '--input', '--output', '--error']),
  ionice: new Set(['-c', '-n', '-p', '-P', '-u', '--class', '--classdata', '--pid', '--pgid', '--uid']),
  strace: new Set(['-e', '-o', '-p', '-s', '-u', '-P']),
  doas: new Set(['-u', '-C']),
  busybox: new Set(),
}

function wrapperValue(wrapper, option) {
  if (WRAPPER_VALUES[wrapper].has(option)) return true
  return wrapper === 'sudo' && /^-[AbEHiknPS]*[ughpCTrtD]$/.test(option)
}

function splitEnvironment(words, index) {
  const option = words[index]
  if (option === '-S' || option === '--split-string') {
    return environmentWords(words, index, words[index + 1] || '', 2)
  }
  if (!option?.startsWith('--split-string=')) return null
  return environmentWords(words, index, option.slice(15), 1)
}

function environmentWords(words, index, text, consumed) {
  const nested = scanShell(text, 0, '', 0, words.sources ? 'guard' : false).commands
  const expanded = [...words.slice(0, index), ...nested.flat(), ...words.slice(index + consumed)]
  if (words.sources) Object.defineProperty(expanded, 'sources', { value: [
    ...words.sources.slice(0, index), ...nested.flatMap((command) => command.sources ?? command),
    ...words.sources.slice(index + consumed),
  ] })
  return expanded
}

function expandEnvironment(words, index) {
  while (words[index]?.startsWith('-')) {
    const split = splitEnvironment(words, index)
    if (split) return split
    const option = words[index++]
    if (WRAPPER_VALUES.env.has(option)) index++
    if (option === '--') break
  }
  return words
}

function afterWrapper(words, index) {
  const wrapper = commandName(words[index++])
  while (words[index]?.startsWith('-')) {
    const option = words[index++]
    if (option === '--') break
    if (wrapper === 'env' && option === '--help') return -1
    if (wrapper === 'command' && /^-[^-]*[vV]/.test(option)) return words.length
    if (wrapperValue(wrapper, option)) index++
  }
  return wrapper === 'timeout' ? index + 1 : index
}

function unwrapCommand(words) {
  let index = 0
  let appended = []
  while (index < words.length) {
    const prefix = prefixLength(words[index])
    if (prefix) { index += prefix; continue }
    const wrapper = commandName(words[index])
    if (!WRAPPERS.has(wrapper)) break
    if (wrapper === 'env') words = expandEnvironment(words, index + 1)
    const next = afterWrapper(words, index)
    if (next < 0) break
    if (wrapper === 'xargs') appended = [xargsInput(words.slice(index + 1, next))]
    index = next
  }
  return commandProvenance(words, index, appended)
}

function commandProvenance(words, index, appended) {
  const result = [...words.slice(index), ...appended]
  if (!words.sources) return result
  Object.defineProperties(result, {
    sources: { value: [...words.sources.slice(index), ...appended] },
    assignments: { value: words.slice(0, index).filter((word) => ASSIGNMENT.test(word)) },
    busybox: { value: words.slice(0, index).some((word) => commandName(word) === 'busybox') },
  })
  return result
}

function xargsInput(options) {
  let count
  for (let index = 0; index < options.length; index++) {
    const option = options[index]
    if (['-n', '--max-args'].includes(option)) count = options[++index]
    else if (option.startsWith('--max-args=')) count = option.slice(11)
    else if (/^-n\d+$/.test(option)) count = option.slice(2)
    else if (WRAPPER_VALUES.xargs.has(option)) index++
  }
  return count === '1' ? '$()' : '$@'
}

function prefixLength(word) {
  if (word === 'function') return 2
  return ASSIGNMENT.test(word) || PREFIXES.has(word) ? 1 : 0
}

function innerShell(words) {
  const name = commandName(words[0])
  if (name === 'eval') return words.slice(1).join(' ')
  if (name === 'trap') return trapBody(words)
  if (name === 'script') return scriptBody(words)
  if (name === 'find') return findBody(words)
  if (name === 'watch') return words.slice(afterWatch(words)).join(' ')
  if (!SHELLS.has(name) && name !== 'su') return null
  return shellBody(words)
}

function trapBody(words) {
  return words[words[1] === '--' ? 2 : 1] ?? null
}

function shellBody(words) {
  for (let index = 1; index < words.length; index++) {
    const option = words[index]
    if (!option.startsWith('-') || option === '--') {
      if (commandName(words[0]) === 'su') continue
      return null
    }
    if (/^-[^-]*c/.test(option)) return words[index + 1] ?? null
    if (shellOptionValue(option)) index++
  }
  return null
}

function shellOptionValue(option) {
  return /^[-+][^-]*[oO]$/.test(option) || ['--rcfile', '--init-file'].includes(option)
}

function scriptBody(words) {
  for (let index = 1; index < words.length; index++) {
    if (words[index] === '--command') return words[index + 1] ?? null
    if (words[index].startsWith('--command=')) return words[index].slice(10)
    if (/^-[^-]*c$/.test(words[index])) return words[index + 1] ?? null
  }
  return null
}

function findBody(words) {
  const index = words.findIndex((word) => ['-exec', '-execdir', '-ok', '-okdir'].includes(word))
  if (index < 0) return null
  const end = words.findIndex((word, position) => position > index && [';', '+'].includes(word))
  return words.slice(index + 1, end < 0 ? undefined : end)
    .map((word) => `'${word.replace(/'/g, "'\\''")}'`).join(' ')
}

function afterWatch(words) {
  let index = 1
  while (words[index]?.startsWith('-')) {
    if (['-n', '--interval'].includes(words[index++])) index++
  }
  return index
}

/** Return simple command argv arrays, including substitutions and explicit shell -c bodies.
 * Quoted arguments remain ONE word; no search ever treats their contents as command heads.
 * Stdin is code only for a shell that executes it (no script file, no -c body); any other
 * unquoted heredoc contributes only its substitutions.
 * The 'guard' mode additionally retains non-enumerable source words and assignment
 * prefixes, so a caller can distinguish quoted expansions without evaluating them.
 */
export function simpleCommands(command, depth = 0, splitSubstitutions = false) {
  if (depth > 24) throw new Error('shell nesting limit exceeded')
  const commands = []
  for (const raw of scanShell(String(command), 0, '', depth, splitSubstitutions).commands) {
    const words = unwrapCommand(raw)
    if (!words.length) {
      if (splitSubstitutions === 'guard' && raw.length) commands.push(words)
      continue
    }
    commands.push(words)
    const inner = innerShell(words)
    if (inner !== null) commands.push(...simpleCommands(inner, depth + 1, splitSubstitutions))
  }
  return commands
}
