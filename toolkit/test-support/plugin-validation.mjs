import { stripVTControlCharacters } from 'node:util'

const BIN_WARNING = 'bin: claude.ai refuses a plugin with files in its bin/ folder, though Claude Code loads it. To publish there, move the files to another folder and run them by path.'
// The advisory's explanation varies by host release; a second "field:" diagnostic
// carried in the same bullet is never part of it.
const ICON_WARNING = /^\.claude-plugin\/plugin\.json icon: No icon \(ICON_MISSING\)\.[^:]*$/
// An unknown heading is informational unless its own words say it carries problems.
const DIAGNOSTIC_WORDS = /\b(warn|warning|warnings|error|errors|fail|failed|failure|invalid|problems?)\b/i

function diagnosticProblem(state, diagnostic) {
  if (state.section === 'information') return
  if (!state.remaining) return `unclassified diagnostic: ${diagnostic}`
  state.remaining -= 1
  if (state.section === 'warning' && diagnostic === BIN_WARNING) { state.strictWarnings += 1; return }
  if (state.section === 'directory-warning' && ICON_WARNING.test(diagnostic)) return
  return diagnostic
}

function startSection(state, problems, section, remaining = 0) {
  if (state.remaining) problems.push('incomplete diagnostic section')
  state.section = section
  state.remaining = remaining
}

function consumeLine(state, problems, raw) {
  const line = raw.trim()
  // U+FE0F: the host may print the glyph in emoji presentation (⚠️).
  const heading = line.match(/^(?:[⚠✘]️?\s*)?Found (\d+) (plugin directory )?(warning|error)s?:(.*)$/i)
  if (heading) {
    if (heading[4].trim()) problems.push(`text after a count heading: ${heading[4].trim()}`)
    startSection(state, problems, `${heading[2] ? 'directory-' : ''}${heading[3].toLowerCase()}`, Number(heading[1]))
    return
  }
  // The host puts section headings at column zero and their bullets beneath
  // them. Classify headings before bullets, never by a capability's wording.
  if (!line.startsWith('❯') && /^\S.*:/.test(raw)) {
    if (DIAGNOSTIC_WORDS.test(line.slice(0, line.indexOf(':')))) problems.push(`unrecognized diagnostic heading: ${line}`)
    startSection(state, problems, 'information')
    return
  }
  if (!line.startsWith('❯')) return
  const problem = diagnosticProblem(state, line.slice(1).trim())
  if (problem) problems.push(problem)
}

function expectedResult(status, text, strictWarnings) {
  const passed = /^\s*(?:✔️?\s*)?Validation passed\s*$/m.test(text) && !/Validation failed/.test(text)
  if (status === 0 && passed) return true
  return status === 1 && strictWarnings > 0 && !passed
    && /Validation failed \(--strict treats warnings as errors\)/.test(text)
}

// Pin diagnostics, not a particular host release's strict exit status. Directory
// advisories are checked too, even though the host says they do not affect status.
export function validationProblems(status, output) {
  const text = stripVTControlCharacters(output)
  const problems = [], state = { section: '', remaining: 0, strictWarnings: 0 }
  for (const raw of text.split(/\r?\n/)) consumeLine(state, problems, raw)
  if (state.remaining) problems.push('incomplete diagnostic section')
  if (!expectedResult(status, text, state.strictWarnings)) problems.push(`unexpected validator result (exit ${status})`)
  return problems
}
