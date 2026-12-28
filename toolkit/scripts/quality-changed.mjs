#!/usr/bin/env node
import { dirname } from 'node:path'
import { realpathSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { git, resolveBase, resolveCommit, changedFiles, isCodeSubject, readSubject } from './quality-changed-git.mjs'
import { createLinter, lintText } from './quality-changed-lint.mjs'
import { regressions } from './quality-changed-measure.mjs'
import { selectChangedScope } from './quality-changed-scope.mjs'
import { scaleConfig } from './quality-code-scale-lint.mjs'
import { judgeScale, scaleSection } from './quality-code-scale.mjs'

// The scale is opt-in: a project with no toolkit/package.json has not switched it on.
function readPackage() {
  try { return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) }
  catch (error) { if (error.code === 'ENOENT') return {}; throw error }
}
function readScaleMode() {
  const mode = readPackage().qualityRatchets?.codeScale ?? 'off'
  if (!['off', 'warn', 'enforce'].includes(mode)) throw new Error('codeScale must be off, warn, or enforce')
  return mode
}

function parseArgs(argv) {
  const options = { base: process.env.WT_QUALITY_BASE, subject: undefined }
  for (let i = 0; i < argv.length; i += 2) {
    const key = { '--base': 'base', '--subject-ref': 'subject' }[argv[i]]
    if (!key || !argv[i + 1] || argv[i + 1].startsWith('-')) throw new Error('usage: quality-changed.mjs [--base <ref>] [--subject-ref <ref>]')
    options[key] = argv[i + 1]
  }
  return options
}
async function compare(eslint, root, base, subject, file, checkerRoot, mode, records) {
  const text = file.deleted ? '' : readSubject(root, subject, file.path)
  const previous = file.added ? '' : git(root, ['show', `${base}:${file.source}`])
  const current = await lintText(eslint, checkerRoot, file.path, text, mode)
  const before = await lintText(eslint, checkerRoot, file.path, previous, mode)
  if (mode !== 'off') records.push({ file: file.path, current: current.scale, before: before.scale })
  const legacy = regressions(file.path, current.rules, before.rules, current.functions, before.functions)
  const retained = mode === 'enforce' ? legacy.filter((line) => !line.includes(': max-lines-per-function ')) : legacy
  const fatal = mode === 'off' ? current.fatal : current.fatal.map((line) => `not judged: ${line}`)
  return [...fatal, ...retained]
}
export async function runCli(argv) {
  try {
    const options = parseArgs(argv)
    const checkerRoot = git(dirname(fileURLToPath(import.meta.url)), ['rev-parse', '--show-toplevel']).trim()
    const root = process.env.WT_CERTIFICATION_INPUT_ROOT ?? checkerRoot
    const base = resolveBase(root, options.base)
    const subject = options.subject ? resolveCommit(root, options.subject) : undefined
    const mode = readScaleMode(), verdicts = []
    const files = changedFiles(root, base, subject, mode !== 'off')
      .filter((file) => file.deleted ? isCodeSubject(root, base, file.source) : isCodeSubject(root, subject, file.path))
    const { selected, skipped } = await selectChangedScope(checkerRoot, files)
    const eslint = createLinter(checkerRoot, await scaleConfig(mode)), problems = []
    for (const file of selected) problems.push(...await compare(eslint, root, base, subject, file, checkerRoot, mode, verdicts))
    appendScale(mode, verdicts, skipped, problems)
    for (const problem of problems) console.log(problem)
    for (const file of skipped) console.log(`quality:changed skipped ${file.path} — ${file.reason}`)
    console.log(`quality:changed ${selected.length} files checked; ${problems.length} regressions; ${skipped.length} files skipped`)
    if (!problems.length && process.env.WT_CERTIFICATION_NONCE) console.log(`WT_OWNER_CHECKED=${process.env.WT_CERTIFICATION_NONCE}`)
    return problems.length ? 1 : 0
  } catch (error) { console.error(`quality:changed TOOL ERROR: ${error.message.replace(/[\r\n]/g, ' ')}; pass --base <ref> or WT_QUALITY_BASE`); return 2 }
}
function appendScale(mode, verdicts, skipped, problems) {
  const scale = scaleSection(mode, mode === 'off' ? [] : [judgeScale('', combinedShapes(verdicts, 'current'), combinedShapes(verdicts, 'before'))])
  problems.push(...scale.problems)
  for (const line of scale.lines) console.log(line)
  if (mode === 'off') return
  for (const file of skipped.filter((entry) => entry.reason === 'Ignored by repository ESLint configuration.')) {
    const message = `${file.path}: not judged: ${file.reason}`
    if (mode === 'enforce') problems.push(message)
    else console.log(`quality: WARNING ${message}`)
  }
}
function qualify(file, shape) {
  return { functions: shape.functions.map((fn) => ({ ...fn, file, id: `${file}:${fn.id}`, group: `${file}:${fn.group}` })),
    findings: shape.findings.map((finding) => ({ ...finding, file, owner: `${file}:${finding.owner}` })) }
}
function combinedShapes(records, key) {
  const shapes = records.map((entry) => qualify(entry.file, entry[key]))
  return { functions: shapes.flatMap((shape) => shape.functions), findings: shapes.flatMap((shape) => shape.findings) }
}
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) process.exitCode = await runCli(process.argv.slice(2))
