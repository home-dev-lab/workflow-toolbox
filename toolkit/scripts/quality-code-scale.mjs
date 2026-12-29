// Pure verdicts over the function evidence already collected by quality:changed.
export const COGNITIVE_RULE = 'sonarjs/cognitive-complexity'
const REASON = /^\s*\/\/ (complexity|quality-accepted (\S+)): (.*)$/
export function reasonsAbove(lines, line) {
  const reasons = {}
  const codeAt = line > 0 ? line - 1 : lines.findIndex((text) => !/^(?:#!|\/\/)/.test(text))
  for (let at = codeAt - 1; at >= 0; at--) {
    const match = REASON.exec(lines[at])
    if (!match) break
    if (!match[2] || match[2] !== COGNITIVE_RULE) reasons[match[2] ?? COGNITIVE_RULE] ??= match[3].trim()
  }
  return reasons
}
const explained = (reason) => reason !== undefined && reason.split(/\s+/).filter((word) => /\p{L}/u.test(word)).length >= 4
function pairing(current, before) {
  const free = new Set(before), pairs = new Map()
  const tests = [(a, b) => a.group === b.group && a.scaleHash === b.scaleHash,
    (a, b) => a.group === b.group, (a, b) => a.scaleHash === b.scaleHash]
  for (const same of tests) for (const fn of current) {
    if (pairs.has(fn.id)) continue
    const old = [...free].find((candidate) => same(fn, candidate))
    if (old) { pairs.set(fn.id, old); free.delete(old) }
  }
  return pairs
}
function judgeFunction(file, fn, old, verdict) {
  if (old && fn.scaleHash === old.scaleHash && fn.value <= old.value) return
  if (fn.value < 10) return
  const where = `${fn.file ?? file}:${fn.start.line}: cognitive complexity ${fn.value} in ${fn.group}`
  if (fn.value <= 15) { verdict.notices.push(`${where}: please simplify, under 10 is the standard`); return }
  if (old && fn.value <= old.value) return
  judgeHighFunction(where, fn, verdict)
}
function judgeHighFunction(where, fn, verdict) {
  if (fn.value <= 20 && explained(fn.reasons[COGNITIVE_RULE])) { verdict.accepted++; return }
  const remedy = fn.value > 20 ? 'split it; refused even with a written reason'
    : 'split it, or write at least four words on the line above: // complexity: <reason>'
  verdict.refused.push(`${where}: ${remedy}`)
}
function judgeFindings(file, findings, before, pairs, verdict) {
  const free = new Set(before)
  for (const finding of findings) {
    const owner = pairs.get(finding.owner)?.id ?? finding.owner
    const old = [...free].find((item) => matchingFinding(item, finding, owner))
    if (old && (finding.rule !== 'max-lines-per-function' || finding.value <= old.value)) { free.delete(old); continue }
    if (finding.rule !== 'max-lines-per-function' && explained(finding.reasons[finding.rule])) { verdict.accepted++; continue }
    verdict.refused.push(`${finding.file ?? file}:${finding.line}: ${finding.rule}: ${finding.message} ${findingRemedy(finding.rule)}`)
  }
}
function findingRemedy(rule) {
  return rule === 'max-lines-per-function' ? 'Split it; the limit is 40 lines per function.'
    : `Fix it, or write at least four words directly above: // quality-accepted ${rule}: <reason>`
}
function matchingFinding(old, finding, owner) {
  if (old.rule !== finding.rule || old.owner !== owner) return false
  if (finding.rule === 'max-lines-per-function') return true
  return explained(old.reasons[old.rule]) || !explained(finding.reasons[finding.rule])
}
export function judgeScale(file, current, before) {
  const verdict = { refused: [], notices: [], accepted: 0 }
  const pairs = pairing(current.functions, before.functions)
  for (const fn of current.functions) judgeFunction(file, fn, pairs.get(fn.id), verdict)
  judgeFindings(file, current.findings, before.findings, pairs, verdict)
  return verdict
}
export function scaleSection(mode, verdicts) {
  if (mode === 'off') return { lines: [], problems: [] }
  const refused = verdicts.flatMap((verdict) => verdict.refused)
  const notices = verdicts.flatMap((verdict) => verdict.notices)
  const warnings = mode === 'warn' ? [...notices, ...refused] : notices
  return { lines: [...warnings.map((line) => `quality: WARNING ${line}`),
    `code scale (${mode}): ${refused.length} to refuse; ${notices.length} to simplify; ${verdicts.reduce((sum, verdict) => sum + verdict.accepted, 0)} accepted with a reason`],
  problems: mode === 'enforce' ? refused : [] }
}
