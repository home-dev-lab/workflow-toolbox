import { hostPlatform } from './host/platform.mjs'

// A closed vocabulary, deliberately not a model of procps/BSD option reparsing.
const FIELDS = new Set(('pid ppid pgid pgrp sid tid lwp etime etimes time cputime stat state s ni nice pri ' +
  'rss vsz sz %cpu pcpu %mem pmem comm ucomm ucmd tty tt uid euid ruid user euser ruser ' +
  'lstart start stime wchan nlwp psr').split(' '))
const COMMAND_FIELDS = new Set(['args', 'cmd', 'command'])
const SELECTORS = new Set(['-p', '--pid', '-q', '--quick-pid', '--ppid', '-u', '-U', '--user',
  '-g', '-G', '--group', '-t', '--tty', '-s', '--sid'])
const PIDS = new Set(['-p', '--pid', '-q', '--quick-pid'])
const FORMATS = new Set(['-o', '--format'])
const DISPLAY = new Set(['--no-headers', '-h'])
const PGREP_VALUES = new Set(['--delimiter', '--pid', '--parent', '--pgroup', '--group', '--session',
  '--euid', '--uid', '--terminal', '--older', '--pidfile', '--runstates', '--ns', '--nslist'])

function pgrepCluster(arg) {
  for (let index = 1; index < arg.length; index++) {
    const flag = arg[index]
    if ('al'.includes(flag)) return { unsafe: true }
    if ('dDPgGsuUtOF'.includes(flag)) return { consumes: index === arg.length - 1 }
  }
  return {}
}

export function safePgrep(args) {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (arg === '--') break
    if (PGREP_VALUES.has(arg)) { index++; continue }
    if (/^--list-(?:f(?:u(?:l(?:l)?)?)?|name)(?:=|$)/.test(arg)) return false
    if (!/^-[^-]/.test(arg)) continue
    const cluster = pgrepCluster(arg)
    if (cluster.unsafe) return false
    if (cluster.consumes) index++
  }
  return true
}

function optionParts(arg, source) {
  if (arg.startsWith('--')) {
    const equal = arg.indexOf('=')
    return equal < 0 ? { option: arg } :
      { option: arg.slice(0, equal), value: arg.slice(equal + 1), source: source.slice(source.indexOf('=') + 1) }
  }
  if (!/^-[A-Za-z]/.test(arg)) return { option: arg }
  const cluster = arg.slice(1)
  const position = [...cluster].findIndex((flag) => 'opquUgGts'.includes(flag))
  if (position < 0) return { flags: [...cluster] }
  if (position > 0 && cluster[position] !== 'o') return { option: arg }
  return { flags: [...cluster.slice(0, position)], option: `-${cluster[position]}`,
    ...(position + 1 < cluster.length ? { value: cluster.slice(position + 1),
      source: source.slice(position + 2) } : {}) }
}

function literal(value, source) {
  return !/[$`]/.test(value) && !/[$`]/.test(source)
}

function quotedVariable(source) {
  return /^"\$(?:[A-Za-z_]\w*|\{[A-Za-z_]\w*\})"$/.test(source)
}

function quotedExpansion(source) {
  return quotedVariable(source) || /^"\$\([\s\S]*\)"$/.test(source) || /^"`[^`]*`"$/.test(source)
}

function safePid(value, source) {
  if (value === '$$' && source === '$$') return true
  if (literal(value, source)) return /^\d+(?:,\d+)*$/.test(value)
  return quotedExpansion(source)
}

function noteFormat(state, value, source) {
  if (!value || !literal(value, source)) return false
  const fields = value.trim().split(/[,\s]+/).map((field) => field.split('=')[0])
  // Header text after '=' is data, including spaces; commas still delimit fields.
  const columns = value.includes('=') ? value.split(',').map((field) => field.trim().split('=')[0]) : fields
  if (!columns.every((field) => FIELDS.has(field) || COMMAND_FIELDS.has(field))) return false
  state.format = true
  state.command ||= columns.some((field) => COMMAND_FIELDS.has(field))
  return true
}

function noteSelector(state, option, value, source) {
  if (!value || value.startsWith('-')) return false
  state.selectors++
  if (!PIDS.has(option)) return literal(value, source)
  if (!safePid(value, source)) return false
  state.single = ['-p', '--pid'].includes(option) &&
    (/^\d+$/.test(value) && literal(value, source) || quotedVariable(source))
  return true
}

function safeFlag(state, flag, platform) {
  if (flag === '-h') return platform === 'linux'
  if (!['-e', '-A'].includes(flag)) return false
  state.selectors++
  return true
}

function optionValue(state, option, value, source) {
  if (FORMATS.has(option)) return noteFormat(state, value, source)
  if (SELECTORS.has(option)) return noteSelector(state, option, value, source)
  return option === '--sort' && Boolean(value) && literal(value, source)
}

function safePsArguments(words, state, platform) {
  for (let index = 1; index < words.length; index++) {
    const parts = optionParts(words[index], sourceWord(words, index))
    if (!safeParts(parts, state, platform)) return false
    if (!valueOption(parts.option)) continue
    if (parts.value === undefined) {
      index++
      parts.value = words[index]
      parts.source = sourceWord(words, index)
    }
    if (!optionValue(state, parts.option, parts.value, parts.source ?? '')) return false
  }
  return true
}

function valueOption(option) {
  return SELECTORS.has(option) || FORMATS.has(option) || option === '--sort'
}

function safeParts(parts, state, platform) {
  if (parts.flags && !parts.flags.every((flag) => safeFlag(state, `-${flag}`, platform))) return false
  if (!parts.option) return true
  if (DISPLAY.has(parts.option)) return safeDisplay(parts.option, platform)
  return valueOption(parts.option)
}

function sourceWord(words, index) {
  return words.sources?.[index] ?? words[index]
}

function safeDisplay(option, platform) {
  return option !== '-h' || platform === 'linux'
}

export function safePs(words, platform = hostPlatform) {
  if (words.assignments?.some((word) => /^(?:PS_FORMAT|COLUMNS)=/.test(word))) return false
  const state = { selectors: 0, single: false, format: false, command: false }
  if (!safePsArguments(words, state, platform)) return false
  if (state.command) return state.single && state.selectors === 1
  // BSD/macOS default output includes command arguments. Unknown hosts require -o too.
  return state.format || platform === 'linux' && !words.busybox
}
