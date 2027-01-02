import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createContext, runInContext } from 'node:vm'
import ts from 'typescript'
import path from 'node:path'

const file = 'plugin/skills/adopt/scripts/install.mjs'
const base = execFileSync('git', ['show', `HEAD:${file}`], { encoding: 'utf8' })
const current = readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8')
const names = ['planMigrationItems', 'migrationStay', 'migrateDryRun', 'reportMigrationProjection', 'reportSecondaryMigration']

function functions(source) {
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  return parsed.statements.filter((node) => ts.isFunctionDeclaration(node) && names.includes(node.name?.text))
    .map((node) => node.getText(parsed)).join('\n')
}

function execute(source, kind, state) {
  const events = []
  const context = createContext({ path, SETS: { rules: {} }, process: { stdout: { write: (value) => events.push(['write', value]) } },
    fs: { readdirSync: () => [{ isFile: () => true, name: 'fixture.md' }], statSync: () => ({ size: 17 }) },
    classify: () => ({ state, linkTarget: 'target' }), realFile: () => false,
    legacyRulesDir: () => '/synthetic/rules', fail: (message) => { throw Error(message) },
    listMdFilesRecursive: () => [{ file: '/synthetic/rules/fixture.md', bytes: 17 }],
    sumBytes: (list) => list.reduce((sum, entry) => sum + entry.bytes, 0),
    planSecondaryDirSymlinks: () => ['synthetic link'],
  })
  runInContext(functions(source), context)
  const expression = kind === 'plan' ? "planMigrationItems('/synthetic/rules', '/synthetic/rules/wt', {})"
    : "migrateDryRun('/synthetic/rules/wt', { secondaryDir: '/synthetic/secondary' })"
  let value, error
  try { value = runInContext(expression, context) } catch (caught) { error = caught.message }
  return JSON.parse(JSON.stringify({ value, error, events, exitCode: context.process.exitCode }))
}

let cases = 0
for (const state of ['hand-authored', 'symlink', 'edited', 'edited-unknown', 'clean']) {
  for (const kind of ['plan', 'dry-run']) {
    assert.deepEqual(execute(current, kind, state), execute(base, kind, state))
    cases++
  }
}
const mutated = current.replace('move(s),', 'MUTATED move(s),')
assert.throws(() => assert.deepEqual(execute(mutated, 'dry-run', 'clean'), execute(base, 'dry-run', 'clean')))
console.log(`PASS: ${cases} before/after cases compare output, exit status, errors and ordered writes`)
console.log('RED mutation confirmed: Expected values to be strictly deep-equal:')
