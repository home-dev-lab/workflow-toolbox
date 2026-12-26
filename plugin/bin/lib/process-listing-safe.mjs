// Exact accepted forms, deliberately not a model of procps/BSD option reparsing.
const FIELDS = new Set(('pid ppid pgid pgrp sid tid lwp etime etimes time cputime stat state s ni nice pri ' +
  'rss vsz sz %cpu pcpu %mem pmem comm ucomm ucmd tty tt uid euid ruid user euser ruser ' +
  'lstart start stime wchan nlwp psr args cmd command').split(' '))
const PGREP_FLAGS = new Set('fxnociv')
const PGREP_VALUES = new Set('PuUgGst')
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

function pgrepValue(value, source) {
  return Boolean(value) && (quotedVariable(source) || literalWord(source) && !value.startsWith('-'))
}

function pgrepOption(value, source) {
  if (!/^-[^-]/.test(value)) return null
  for (let index = 1; index < value.length; index++) {
    const flag = value[index]
    if (PGREP_FLAGS.has(flag)) continue
    if (!PGREP_VALUES.has(flag)) return null
    return { value: value.slice(index + 1), source: source.slice(index + 1), selector: flag }
  }
  return literalWord(source) ? { flag: true } : null
}

export function safePgrep(words) {
  let patterns = 0
  for (let index = 1; index < words.length; index++) {
    if (words[index] === '--') return patterns === 0 && pgrepTail(words, index)
    const step = pgrepStep(words, index)
    if (!step) return false
    patterns += Number(step.pattern)
    index = step.index
  }
  // The explicit parent-only form is also useful without a pattern.
  return patterns === 1 || patterns === 0 && parentOnly(words)
}

function pgrepStep(words, index) {
  const value = words[index], source = sourceWord(words, index)
  if (!value.startsWith('-')) return pgrepValue(value, source) ? { index, pattern: true } : null
  const option = pgrepOption(value, source)
  if (!option) return null
  const next = option.flag ? index : pgrepSelector(words, index, option)
  return next < 0 ? null : { index: next, pattern: false }
}

function pgrepTail(words, index) {
  return index === words.length - 2 && pgrepValue(words[index + 1], sourceWord(words, index + 1))
}

function parentOnly(words) {
  return words.length === 3 && words[1] === '-P' || words.length === 2 && /^-P./.test(words[1])
}

function pgrepSelector(words, index, option) {
  const attached = Boolean(option.value)
  if (!attached) index++
  const value = attached ? option.value : words[index]
  const source = attached ? option.source : sourceWord(words, index)
  return pgrepValue(value, source) ? index : -1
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

export function safePs(words) {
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
