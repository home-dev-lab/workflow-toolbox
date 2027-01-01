// Exact accepted forms, deliberately not a model of procps/BSD option reparsing.
const FIELDS = new Set(('pid ppid pgid pgrp sid tid lwp etime etimes time cputime stat state s ni nice pri ' +
  'rss vsz sz %cpu pcpu %mem pmem comm ucomm ucmd tty tt uid euid ruid user euser ruser ' +
  'lstart start stime wchan nlwp psr args cmd command').split(' '))
// Output fields that never carry process arguments, beyond those of the one-PID form above.
const NARROW_FIELDS = new Set([...FIELDS, ...('exe cwd fname cgroup unit uunit slice machine flags f group egroup rgroup ' +
  'gid egid rgid pri_baz rtprio cls class policy wchan maj_flt min_flt majflt minflt size drs trs sess session tpgid ' +
  'tname tgid spid thcount start_time bsdtime bsdstart label').split(' ')]
  .filter((field) => !['args', 'cmd', 'command'].includes(field)))

const names = (text) => new Set(text.split(' '))
// Options left out of these tables are reported: for ps every full-format, BSD and environment flag;
// for pgrep -a/--list-full, and -l/--list-name because macOS prints arguments for -fl.
const PS_GRAMMAR = {
  flags: names('e A a d N H L T m w'),
  values: names('o p q C u U g G s t'),
  longFlags: names('--no-headers --no-heading --no-headings --noheader --noheaders --noheading --noheadings ' +
    '--headers --forest --deselect --cumulative'),
  longValues: names('--format --pid --ppid --quick-pid --sid --sort --user --User --group --Group --tty ' +
    '--cols --columns --width --rows --lines'),
  dashed: names('--sort'),
}
const PGREP_GRAMMAR = {
  flags: names('f x n o c i v w L A q H V h'),
  values: names('P u U g G s t d F r O'),
  longFlags: names('--full --exact --newest --oldest --count --ignore-case --inverse --lightweight --logpidfile ' +
    '--ignore-ancestors --require-handler --quiet --help --version'),
  longValues: names('--delimiter --pgroup --group --parent --session --terminal --euid --uid --older --pidfile ' +
    '--runstates --ns --nslist --cgroup --env --signal'),
  dashed: names('d --delimiter'),
  terminator: true,
}
const PS_OPTIONS = new Set(['-o', '--format', '-p', '--pid'])
const OVERRIDE = /^(?:PS_FORMAT|PS_PERSONALITY|CMD_ENV|I_WANT_A_BROKEN_PS|COLUMNS)=/

function sourceWord(words, index) {
  return words.sources?.[index] ?? words[index] ?? ''
}

function quotedVariable(source) {
  return /^"\$(?:[A-Za-z_]\w*|\{[A-Za-z_]\w*\})"$/.test(source)
}

function literalWord(source) {
  const expanded = source.replace(/\\[\s\S]|'[^']*'/g, '')
  if (/[$`]/.test(expanded)) return false
  return !/[*?[\]{}~]/.test(expanded.replace(/"(?:[^"\\]|\\.)*"/g, ''))
}

// Unquoted {a,b} makes several words, so what looks like one value could carry an option.
function braceList(source) {
  const bare = source.replace(/\\[\s\S]|'[^']*'|"(?:[^"\\]|\\.)*"|\$\{[^}]*\}/g, '')
  const open = bare.indexOf('{')
  return open >= 0 && /,|\.\./.test(bare.slice(open))
}

function shortOption(word, grammar) {
  for (let index = 1; index < word.length; index++) {
    if (grammar.values.has(word[index])) {
      return { name: word[index], prefix: word.slice(0, index + 1), value: word.slice(index + 1) || undefined }
    }
    if (!grammar.flags.has(word[index])) return null
  }
  return { prefix: word }
}

function longOption(word, grammar) {
  if (grammar.longFlags.has(word)) return { prefix: word }
  const [name] = word.split('=', 1)
  if (!grammar.longValues.has(name)) return null
  if (name === word) return { name, prefix: word }
  return { name, prefix: `${name}=`, value: word.slice(name.length + 1) }
}

/** One option of a closed grammar with its value, or null when anything in it is unlisted or not literal. */
function readOption(argv, index, grammar) {
  const word = argv[index], source = sourceWord(argv, index)
  const option = word.startsWith('--') ? longOption(word, grammar) : shortOption(word, grammar)
  if (!option || !literalWord(source) && !source.startsWith(option.prefix)) return null
  if (!option.name || option.value !== undefined) return { ...option, index, source }
  const value = argv[index + 1]
  if (value === undefined || value.startsWith('-') && !grammar.dashed.has(option.name)) return null
  return { ...option, value, index: index + 1, source: sourceWord(argv, index + 1) }
}

function readWord(argv, sources, index, grammar) {
  if (argv[index] === '--' && grammar.terminator) return { index: argv.length, operands: sources.slice(index + 1) }
  if (argv[index].startsWith('-')) return readOption(argv, index, grammar)
  return { index, operands: [sources[index]] }
}

function parseArguments(argv, grammar) {
  const sources = argv.map((_, index) => sourceWord(argv, index))
  if (sources.slice(1).some(braceList)) return null
  const parsed = { operands: [], options: [] }
  for (let index = 1; index < argv.length; index++) {
    const word = readWord(argv, sources, index, grammar)
    if (!word) return null
    if (word.operands) parsed.operands.push(...word.operands)
    else parsed.options.push(word)
    index = word.index
  }
  return parsed
}

/** Without -a/--list-full pgrep prints numbers only. An expansion beside another operand may be an option. */
export function safePgrep(argv) {
  const parsed = parseArguments(argv, PGREP_GRAMMAR)
  return parsed !== null && (parsed.operands.length < 2 || parsed.operands.every(literalWord))
}

/** "$pids" filled by pgrep -d, is one word holding many PIDs. */
export function joinsPids(argv) {
  const parsed = parseArguments(argv, PGREP_GRAMMAR)
  return parsed !== null && parsed.options.some(({ name }) => ['d', '--delimiter'].includes(name))
}

function narrowFormat({ value, source }) {
  const fields = value.replace(/^=/, '').split(/[, ]+/)
  return literalWord(source) && !/\b(?:args|cmd|command)\b/.test(value) &&
    fields.every((field) => /^%?[a-z_]+(?::\d+)?(?:=[\w%-]*)?$/.test(field) && NARROW_FIELDS.has(field.split(/[:=]/)[0]))
}

/** A literal field list without arguments prints none, whichever processes are selected. */
function argumentFreePs(argv) {
  const parsed = parseArguments(argv, PS_GRAMMAR)
  // ps -p 12 34: a plain number is one more PID; any other operand may be a BSD option.
  if (!parsed || !parsed.operands.every((operand) => /^\d+$/.test(operand))) return false
  const formats = parsed.options.filter(({ name }) => ['o', '--format'].includes(name))
  return formats.length > 0 && formats.every(narrowFormat)
}

function psOption(value, source) {
  const equal = value.indexOf('=')
  const option = equal < 0 ? value : value.slice(0, equal)
  if (equal >= 0 && option === '-p') return null
  const optionSource = equal < 0 ? source : source.slice(0, source.indexOf('='))
  if (!PS_OPTIONS.has(option) || !literalWord(optionSource)) return null
  if (equal < 0) return { option }
  return { option, value: value.slice(equal + 1), source: source.slice(source.indexOf('=') + 1) }
}

function safeFormat(value, source) {
  const syntax = /^%?[a-z_]+=?(,%?[a-z_]+=?)*$/.test(value) || /^%?[a-z_]+( +%?[a-z_]+)+$/.test(value)
  return literalWord(source) && syntax &&
    value.split(/[, ]+/).every((field) => FIELDS.has(field.replace(/=$/, '')))
}

function safePid(value, source) {
  if (quotedVariable(source)) return true
  if (['$$', '$PPID', '$!'].includes(source)) return value === source
  return literalWord(source) && /^\d+$/.test(value)
}

/** joinedPids: an earlier pgrep joined its PIDs, so a variable may hold a list rather than one PID. */
export function safePs(argv, { joinedPids = false } = {}) {
  if (argumentFreePs(argv)) return true
  return identifiedPs(argv) && !(joinedPids && argv.some((_, index) => quotedVariable(sourceWord(argv, index))))
}

// One known PID: its own arguments may be read.
function identifiedPs(words) {
  const seen = new Set()
  for (let index = 1; index < words.length; index++) {
    const parts = psOption(words[index], sourceWord(words, index))
    if (!parts) return false
    const format = ['-o', '--format'].includes(parts.option)
    const kind = format ? 'format' : 'pid'
    if (!format && seen.has(kind)) return false
    seen.add(kind)
    if (parts.value === undefined) {
      parts.value = words[++index]
      parts.source = sourceWord(words, index)
    }
    if (typeof parts.value !== 'string') return false
    if (!(format ? safeFormat : safePid)(parts.value, parts.source)) return false
  }
  return seen.size === 2
}

export function listingEnvironmentOverride(words) {
  const exported = words[0] === 'export' ? words.slice(1) : []
  return [...(words.assignments ?? []), ...exported].some((word) => OVERRIDE.test(word))
}
