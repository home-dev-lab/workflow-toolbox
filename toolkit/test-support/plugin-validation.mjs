import { stripVTControlCharacters } from 'node:util'

const BIN_WARNING = 'bin: claude.ai refuses a plugin with files in its bin/ folder, though Claude Code loads it. To publish there, move the files to another folder and run them by path.'
const ICON_WARNING = /^\.claude-plugin\/plugin\.json icon: No icon \(ICON_MISSING\)\./

function diagnosticProblem(state, diagnostic) {
  if (!state.remaining) return `unclassified diagnostic: ${diagnostic}`
  state.remaining -= 1
  if (state.section === 'warning' && diagnostic === BIN_WARNING) { state.strictWarnings += 1; return }
  if (state.section === 'directory-warning' && ICON_WARNING.test(diagnostic)) return
  return diagnostic
}

function expectedResult(status, text, strictWarnings) {
  const passed = /Validation passed/.test(text)
  if (status === 0 && passed) return true
  return status === 1 && strictWarnings > 0 && !passed
    && /Validation failed \(--strict treats warnings as errors\)/.test(text)
}

// Pin diagnostics, not a particular host release's strict exit status. Directory
// advisories are checked too, even though the host says they do not affect status.
export function validationProblems(status, output) {
  const text = stripVTControlCharacters(output)
  const problems = [], state = { section: '', remaining: 0, strictWarnings: 0 }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    const heading = line.match(/Found (\d+) (plugin directory )?(warning|error)s?:/i)
    if (heading) {
      if (state.remaining) problems.push('incomplete diagnostic section')
      state.remaining = Number(heading[1]); state.section = `${heading[2] ? 'directory-' : ''}${heading[3].toLowerCase()}`
      continue
    }
    if (!line.startsWith('❯')) continue
    const problem = diagnosticProblem(state, line.slice(1).trim())
    if (problem) problems.push(problem)
  }
  if (state.remaining) problems.push('incomplete diagnostic section')
  if (!expectedResult(status, text, state.strictWarnings)) problems.push(`unexpected validator result (exit ${status})`)
  return problems
}
