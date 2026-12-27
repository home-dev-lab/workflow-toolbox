#!/usr/bin/env node
// wt-unquoted-tool-glob-guard-hook.mjs — a PreToolUse guard, plugin-level: for a Bash
// or Monitor command that passes a glob pattern to a TOOL OPTION unquoted — `grep --include=*.ts`,
// `find -name *.mjs`, `--exclude=*.log`, `-path */node_modules/*` — QUOTES the word and lets
// the command go on to the normal permission check when that correction is certain (see
// "The correction" below), and DENIES the command otherwise.
//
// WHY. In zsh, a glob with NO match is a hard ERROR, not an empty expansion: the command
// aborts BEFORE any redirection, so `grep -rn X --include=*.ts .` dies with `no matches
// found` and produces nothing on stdout. In a compound command (`A; B` / `A && B`) the whole
// line can die, so EVERY branch's output is empty too.
//
// That is what makes this worth a guard that ACTS rather than an advisory one: the failure
// does not look like a failure. It looks like a clean, empty, believable result — "no hits",
// "the registration isn't there", "the feature is absent". The reliable tell is a ROUND ZERO
// on a check you expected to pass.
//
// The two outcomes are BOTH wrong, which is what makes unquoted always a mistake here:
//   - no match  -> the command never runs, and the silence reads as a finding;
//   - a match   -> the shell expands the pattern against the CURRENT DIRECTORY and hands the
//                  tool concrete filenames, so `--include=*.ts` silently becomes
//                  `--include=app.ts` and the search quietly covers one file instead of a tree.
// There is no case where passing these flags an unquoted glob is what the author meant.
//
// MONITOR COMMANDS are always refused, never corrected. Under a `Bash` matcher the host runs
// this hook for them too, shows it a Bash call and ignores `updatedInput`, so the command would
// run unquoted. The matcher in plugin.json therefore names Monitor: the hook then sees which
// tool it is. Keep the two together.
//
// Safe forms, all deliberately silent: `--include='*.ts'`, `--include="*.ts"`, `-name '*.mjs'`.
//
// ⚠ WHY THIS ONE SHIPS BLOCKING, NOT WARN-ONLY. Every other new guard here ships warn-only
// until its precision is measured on material it did not choose (a false-positive rate at
// unknown quality is worse than no guard). This one was measured before shipping: 5,193
// session transcripts scanned, 82,015 Bash commands; 206 distinct commands matched the
// option-value glob shape after dedup by exact text; each of the 206 fed to this guard's own
// executable as a real PreToolUse payload; result 197 true positives, 0 false positives, 9
// correct silences (its own heredoc/prose exclusions firing correctly). The material was
// entirely unchosen — written before the guard existed, by many sessions, across projects.
//
// ⚠⚠ WHAT IT DOES NOT COVER, so its silence is not read as coverage:
//   - whatever follows a heredoc in the same command: the detector drops that tail;
//   - a bare unquoted glob as an ORDINARY argument (`ls path/prefix*`) — the same shell abort
//     applies, but there the glob is usually meant for the shell to expand, so flagging it
//     would refuse correct work; the narrow flag set below is where unquoted is unambiguously
//     wrong, never where it might be intended;
//   - `--include` / `-name` written with a variable (`--include=$PAT`) — a different hazard;
//   - the sibling zsh traps this guard says nothing about: unquoted word-splitting
//     (`for x in $LIST`), or `$var:path` being read as a parameter modifier rather than
//     concatenation;
//   - any tool other than Bash and Monitor, and any shell other than the one actually running
//     the command (the hazard is zsh-specific; a bash-only session would not hit the abort
//     half of it, though the silent-expansion half still applies in bash too).

import { readFileSync } from 'node:fs'
import { runFailOpenHook } from './lib/fail-open-trace.mjs'
import { recordGuardEvent } from './lib/guard-journal.mjs'

function readInput() {
  try {
    return JSON.parse(readFileSync(0, 'utf8')) || {}
  } catch {
    return {}
  }
}

// A glob character that the shell would try to expand, in a token that is NOT quoted.
// Two shapes, matching how these flags are written in practice:
//   --include=*.ts / --exclude=*.log        (flag=value)
//   -name *.mjs / -path */node_modules/*    (flag<space>value)
const FLAG_EQ_GLOB = /(--(?:include|exclude|include-dir|exclude-dir)=)(?!['"])([^\s'"]*[*?[][^\s'"]*)/
const FLAG_SP_GLOB = /(^|\s)(-(?:name|iname|path|ipath|wholename)\s+)(?!['"])([^\s'"]*[*?[][^\s'"]*)/

// A command line carries CODE and DATA in the same string. A heredoc body (a commit message, a
// file being written) and a markdown span in backticks are DATA: the shell never expands them,
// so a glob there is prose, not a command. Strip data spans before matching, or the guard nags
// on — or here, REFUSES — text that merely describes the shape it guards, and a guard that
// refuses correct work gets switched off, taking its real cases with it.
function stripDataSpans(cmd) {
  let out = cmd
  // Heredoc bodies: <<'TAG' ... TAG   /  <<TAG ... TAG  (quoted or bare, optional -)
  out = out.replace(/<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1[\s\S]*?^\2$/gm, '<<HEREDOC')
  // Unterminated heredoc (the tag never closes inside this command): drop the tail.
  out = out.replace(/<<-?\s*(['"]?)[A-Za-z_][A-Za-z0-9_]*\1[\s\S]*$/, '<<HEREDOC')
  // Markdown/backtick spans — prose quoting a command rather than running it.
  out = out.replace(/`[^`]*`/g, '`CODESPAN`')
  // QUOTED spans, single and double. The hazard REQUIRES the glob to be unquoted in the
  // shell's own parse: anything inside quotes is never expanded, so it can neither abort the
  // command nor silently become a filename — whether it is a real argument or an example
  // string being passed to something else. Removing quoted spans first leaves exactly the
  // dangerous population behind, and is why this guard can stay quiet on text ABOUT the trap.
  out = out.replace(/'[^']*'/g, "'Q'").replace(/"[^"]*"/g, '"Q"')
  return out
}

// ── The correction ──────────────────────────────────────────────────────────────────────────
// The scanner below reads the command the way a shell splits it into words, and THROWS on any
// construct it does not model. A throw, an uncertain word or a disagreement with the detector
// above all end in the refusal: a wrong rewrite would run a command nobody wrote.

const TOOL_FLAGS = {
  grep: { equals: ['--include', '--exclude', '--include-dir', '--exclude-dir'], separate: [] },
  find: { equals: [], separate: ['-name', '-iname', '-path', '-ipath', '-wholename'] },
}
const EQ_WORD = new RegExp(`^(?:${Object.values(TOOL_FLAGS).flatMap(flags => flags.equals).join('|')})=.*[*?[]`)
const SP_FLAG = new RegExp(`^(?:${Object.values(TOOL_FLAGS).flatMap(flags => flags.separate).join('|')})$`)
const GLOB_CHARACTER = /[*?[]/
// Single quotes keep every one of these characters literal, so nothing the shell would have
// done to the word is lost except the glob expansion itself.
const CERTAIN_TEXT = /^[^\s'"`$\\~{}]+$/
const WORD_BOUNDARY = /^[ \t\n;|&)]?$/
// Commands and keywords that read their words again (a second evaluation) or as patterns.
const REREADS_WORDS = /^(?:.*\/)?(?:eval|ssh|watch|wsl(?:\.exe)?|case|\[\[)$/
const GREP_NO_ARGUMENT = /^(?:-[EFGPivwxclLqsbHhnoTzZaIrRUy]+|--(?:recursive|ignore-case|line-number|files-with-matches))$/

function giveUp(construct) {
  throw new Error(`not modelled: ${construct}`)
}

/** Consume `pattern` (sticky) at the current position, or leave the position alone. */
function take(state, pattern) {
  pattern.lastIndex = state.position
  const match = pattern.exec(state.command)
  if (match) state.position = pattern.lastIndex
  return match
}

function skipDoubleQuoted(state) {
  while (!take(state, /"/y)) {
    if (!take(state, /[^"\\$`]+|\\[\s\S]/y) && !takeExpansion(state)) giveUp('double quote')
  }
}

/** `$…` and backtick forms, valid both in a bare word and between double quotes. */
function takeExpansion(state) {
  if (take(state, /`(?:[^`\\]|\\[\s\S])*`|\$\(\([^()'"`$\\]*\)\)|\$\{[^{}'"`$\\]*\}/y)) return true
  if (take(state, /\$\(\(|\$\{/y)) giveUp('nested expansion')
  if (take(state, /\$\(/y)) {
    scanCommands(state, { nested: true, closed: true })
    return true
  }
  return Boolean(take(state, /\$/y))
}

function takeQuoted(state) {
  if (take(state, /\\[\s\S]|'[^']*'|\$'(?:[^'\\]|\\[\s\S])*'/y)) return true
  if (!take(state, /\$?"/y)) return false
  skipDoubleQuoted(state)
  return true
}

/** Read one word; the returned text is the part of it that no quote or escape protects. */
function scanWord(state, context, nested) {
  const start = state.position
  let bare = ''
  for (;;) {
    const plain = take(state, /[^\s;|&()<>'"`$\\]+/y)
    if (plain) bare += plain[0]
    else if (!takeQuoted(state) && !takeExpansion(state)) break
  }
  const { position: end, command } = state
  if (end === start) giveUp('character')
  if (/^\((?!\))/.test(command.slice(end, end + 2))) giveUp('parenthesis inside a word')
  if (REREADS_WORDS.test(bare)) giveUp(bare)
  if (isFlagged(bare, context.previous)) {
    state.flagged.push({ start, end, nested, role: optionRole(context, bare) })
  }
  updateContext(context, command.slice(start, end), bare)
  return bare
}

function optionRole(context, bare) {
  const flags = Object.hasOwn(TOOL_FLAGS, context.head) ? TOOL_FLAGS[context.head] : null
  if (!flags || context.understood === false) return false
  return (context.head === 'grep' && bare !== '--include-dir' && !bare.startsWith('--include-dir=') &&
    flags.equals.includes(bare.split('=')[0])) || flags.separate.includes(context.previous)
}

/** A prefix is certain only while each word has a known role in this tool's grammar. */
function understoodWord(context, text) {
  const unquoted = text.replace(/'[^']*'|"(?:[^"\\]|\\[\s\S])*"/g, '')
  if (unquoted.includes('\\')) return false
  if (!context.head) return /^[A-Za-z_][A-Za-z0-9_]*=[^\s'"`$\\~{}]*$/.test(text) || /^(grep|find)$/.test(text)
  const spelling = text.replace(/^['"]|['"]$/g, '')
  if (spelling === '--') return false
  if (context.head === 'find') return !/^(?:-exec|-execdir|-ok|-okdir)$/.test(spelling)
  if (context.head !== 'grep' || spelling.startsWith('--include-dir')) return false
  return !spelling.startsWith('-') || GREP_NO_ARGUMENT.test(text) || /^--[a-z][a-z-]*=/.test(text)
}

function updateContext(context, text, bare) {
  if (!understoodWord(context, text)) context.understood = false
  if (!context.head && /^[A-Za-z_][A-Za-z0-9_]*=[^\s'"`$\\~{}]*$/.test(text)) return
  if (!context.head) context.head = text
  context.previous = bare
}

function isFlagged(bare, previous) {
  return EQ_WORD.test(bare) || (SP_FLAG.test(previous) && GLOB_CHARACTER.test(bare))
}

function openHeredoc(state) {
  const match = take(state, /<<(-?)[ \t]*(?:'([\w.-]+)'|"([\w.-]+)"|([\w.-]+))(?=[\s;|&<>)]|$)/y)
  if (!match) return false
  state.heredocs.push({ tabs: match[1] === '-', tag: match[2] ?? match[3] ?? match[4] })
  return true
}

function skipHeredocBodies(state) {
  for (const { tabs, tag } of state.heredocs.splice(0)) {
    let line
    do {
      if (state.position >= state.command.length) giveUp('unterminated heredoc')
      line = take(state, /([^\n]*)(?:\n|$)/y)[1]
    } while ((tabs ? line.replace(/^\t+/, '') : line) !== tag)
  }
}

/** Consume one operator between words; true when it also starts a new command. */
function takeSeparator(state, nested) {
  if (take(state, /\n/y)) {
    skipHeredocBodies(state)
    return true
  }
  if (take(state, /[;|]|&(?!>)/y)) return true
  if (!take(state, /\((?!\))/y)) return false
  scanCommands(state, { nested, closed: true })
  return true
}

/** Consume what may stand between two words of one command: blanks, comments, redirections. */
function takeGap(state, context) {
  if (take(state, /[ \t]+|#[^\n]*|\(\)/y) || openHeredoc(state)) return true
  if (take(state, /[<>=]\(/y)) {
    context.understood = false
    scanCommands(state, { nested: true, closed: true })
    return true
  }
  if (take(state, /\\\n|&?>|</y)) {
    context.understood = false
    return true
  }
  return false
}

/** Read commands up to the end, or up to the `)` that closes them. */
function scanCommands(state, { nested, closed }) {
  let context = { head: '', previous: '' }
  while (state.position < state.command.length) {
    if (take(state, /\)/y)) {
      if (!closed) giveUp('stray closing parenthesis')
      return
    }
    if (takeSeparator(state, nested)) context = { head: '', previous: '' }
    else if (!takeGap(state, context)) scanWord(state, context, nested)
  }
  if (closed || state.heredocs.length) giveUp('unterminated construct')
}

function flaggedWords(command) {
  const state = { command, position: 0, flagged: [], heredocs: [] }
  scanCommands(state, { nested: false, closed: false })
  return state.flagged.map(({ start, end, nested, role }) => {
    const text = command.slice(start, end)
    return { start, end, text, certain: role && !nested && CERTAIN_TEXT.test(text) && WORD_BOUNDARY.test(command[end] ?? '') }
  })
}

/** How many unquoted globs the detector sees in the command. */
function detectedCount(command) {
  const stripped = stripDataSpans(command)
  return [FLAG_EQ_GLOB, FLAG_SP_GLOB]
    .reduce((count, pattern) => count + [...stripped.matchAll(new RegExp(pattern, 'g'))].length, 0)
}

/** The corrected command and the words quoted in it, or null when any part of it is uncertain. */
function certainCorrection(command) {
  if (command.includes('<<')) return null
  try {
    const words = flaggedWords(command)
    // Both readings must agree on how many words are at fault. The scanner can see one that the
    // detector does not (after a heredoc), and only what the detector flags may be rewritten.
    if (words.length !== detectedCount(command) || !words.every(word => word.certain)) return null
    let corrected = ''
    let copied = 0
    for (const { start, end, text } of words) {
      corrected += `${command.slice(copied, start)}'${text}'`
      copied = end
    }
    corrected += command.slice(copied)
    if (detectedCount(corrected) || flaggedWords(corrected).length) return null
    return { command: corrected, words: words.map(word => word.text) }
  } catch {
    return null
  }
}

function report(input, decision, reason, output) {
  const written = recordGuardEvent({
    guard: 'wt-unquoted-tool-glob-guard-hook.mjs',
    decision,
    session: input.session_id,
    agent: input.agent_id,
    class: 'unquoted-glob',
    reason,
  })
  if (decision === 'corrected' && !written) return false
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { ...output, hookEventName: 'PreToolUse' } }))
  return true
}

function refuse(input, shown, fixed) {
  report(input, 'blocked', shown, {
    permissionDecision: 'deny',
    permissionDecisionReason:
      `[workflow-toolbox glob guard] Refused: Unquoted glob passed to a tool flag: ` +
      `\`${shown}\`. In zsh a glob with NO match is a hard ERROR that aborts the command ` +
      'before any redirection — so the command produces nothing and the emptiness reads ' +
      'as a real finding ("no hits", "not registered", "absent"). And if it DOES match, ' +
      'the shell expands it against the current directory, so the tool silently receives ' +
      'concrete filenames instead of the pattern. Both outcomes are wrong. There is no ' +
      `case where this flag is meant to take an unquoted glob. Quote it: \`${fixed}\`.`,
  })
}

// No `permissionDecision` here: an "allow" would skip the permission check of the command.
function correct(input, { command, words }) {
  const quoted = words.map(word => `\`'${word}'\``)
  return report(input, 'corrected', words.join(' '), {
    updatedInput: { ...input.tool_input, command },
    additionalContext:
      `[workflow-toolbox glob guard] Quoted before running: ${quoted.join(' ')}. ` +
      'Quote it yourself next time: unquoted, zsh aborts the command when no file matches.',
  })
}

function shellCommand(input) {
  if (input.hook_event_name !== 'PreToolUse' || !['Bash', 'Monitor'].includes(input.tool_name)) return ''
  const command = input.tool_input?.command
  return typeof command === 'string' ? command : ''
}

function main() {
  const input = readInput()
  const raw = shellCommand(input)
  const cmd = stripDataSpans(raw)

  const eq = cmd.match(FLAG_EQ_GLOB)
  const sp = cmd.match(FLAG_SP_GLOB)
  if (!eq && !sp) return

  const correction = input.tool_name === 'Bash' && certainCorrection(raw)
  if (correction && correct(input, correction)) return

  const [flag, glob] = eq ? [eq[1], eq[2]] : [`${sp[2].trim()} `, sp[3]]
  refuse(input, `${flag}${glob}`, `${flag}'${glob}'`)
}

runFailOpenHook('wt-unquoted-tool-glob-guard-hook.mjs', main)
