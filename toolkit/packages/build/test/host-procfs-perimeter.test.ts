import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import ts from 'typescript'
import { afterEach, describe, expect, it, vi } from 'vitest'
// Repository input enumeration is not a Git integration: ignored fixture paths are explicit.
vi.mock('../../../scripts/git-ignored-inputs.mjs', async (original) => ({
  ...await original<object>(), listGitIgnoredPaths: () => ({ status: 'listed', paths: [] }),
}))
// @ts-expect-error ESM census module
import { loadHostPrimitiveAllowList, sourceFiles } from '../../../scripts/host-primitive-census.mjs'
// @ts-expect-error Function-hook collector ships as JavaScript source text
import { SNAPSHOT_PROGRAM } from '../../../../plugin/hooks/snapshot-program.js'

const ROOT = resolve(import.meta.dirname, '../../../../plugin')
const PROC_SEGMENTS = new Set(['stat', 'cmdline', 'status', 'cwd', 'environ', 'fd', 'fdinfo', 'uptime', 'loadavg'])
const temporaryDirectories: string[] = []

// The census lists files under the real plugin root; each is read back through ROOT, so every read is a
// committed repository input, and a listed file outside the plugin root fails the test instead of being read.
function pluginFile(file: string): string {
  const rest = relative(realpathSync(ROOT), file)
  if (rest === '..' || rest.startsWith(`..${sep}`) || isAbsolute(rest)) throw new Error(`census listed a file outside the plugin root: ${file}`)
  return join(ROOT, rest)
}

function procfsDeclarations(root?: string): string[] {
  return [...loadHostPrimitiveAllowList(root).keys()].filter((key: string) => key.endsWith(':literal /proc'))
}

function fixtureDeclarations(file: string, primitive: string): string {
  const root = mkdtempSync(join(tmpdir(), 'host-procfs-perimeter-'))
  temporaryDirectories.push(root)
  writeFileSync(join(root, file), JSON.stringify({ [primitive]: 1 }))
  return root
}

afterEach(() => {
  for (const root of temporaryDirectories.splice(0)) rmSync(root, { recursive: true, force: true })
})

function isProcRoot(node: ts.Node): boolean {
  return (ts.isStringLiteralLike(node) || ts.isTemplateHead(node)) && /^\/proc(?:\/|$)/.test(node.text)
}

function isProcJoin(node: ts.Node, ast: ts.SourceFile): boolean {
  if (!ts.isCallExpression(node) || !/(?:^|\.)join$/.test(node.expression.getText(ast))) return false
  if (/^(?:procRoot|procDir|processDir)$/.test(node.arguments[0]?.getText(ast) ?? '')) return true
  return node.arguments.some((arg) => ts.isStringLiteralLike(arg) && PROC_SEGMENTS.has(arg.text))
}

function parsedViolations(file: string, source: string, descriptorsOnly = false): string[] {
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const violations: string[] = []
  const visit = (node: ts.Node) => {
    if (!descriptorsOnly && isProcRoot(node)) {
      violations.push(`${file}:${ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1}: procfs root`)
    }
    if (isProcJoin(node, ast)) violations.push(`${file}:${ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1}: procfs path construction`)
    ts.forEachChild(node, visit)
  }
  visit(ast)
  return violations
}

describe('procfs host perimeter', () => {
  it('keeps every census procfs literal inside the host boundary', () => {
    const findings = procfsDeclarations(resolve(import.meta.dirname, '../../../scripts/host-primitive-allow-list'))
    // The census test "pins each declared file and primitive to the tree that ships" catches undeclared access.
    expect(findings, 'procfs root literals belong only to plugin/bin/lib/host').toEqual([])
  })

  it('also keeps template roots and embedded collector paths inside the host boundary', () => {
    const files: string[] = [...sourceFiles(ROOT).map(pluginFile), join(ROOT, 'hooks', 'snapshot-cli')]
    const violations = files.flatMap((file) => parsedViolations(relative(ROOT, file), readFileSync(file, 'utf8')))
    violations.push(...parsedViolations('hooks/snapshot-program.js:collector', SNAPSHOT_PROGRAM))
    expect(violations, 'procfs reads and path construction belong only to the host boundary').toEqual([])
  })

  it('keeps wake-floor descriptor and repeated identity paths behind named host operations', () => {
    const file = 'bin/lib/wake-floor-in-flight.mjs'
    const violations = parsedViolations(file, readFileSync(join(ROOT, file), 'utf8'), true)
    expect(violations, 'wake-floor must not construct stat, cmdline, environ, cwd, fd, or fdinfo paths').toEqual([])
  })
})

describe('procfs declaration guard', () => {
  it.each([
    ['literal /proc', ['a.mjs:literal /proc']],
    ['fs import', []],
  ])('checks the declared primitive %s', (primitive, expected) => {
    const root = fixtureDeclarations('a.mjs.json', primitive as string)

    expect(procfsDeclarations(root)).toEqual(expected)
  })

  it.skipIf(process.platform === 'win32')('detects procfs in a colon-containing declaration filename', () => {
    const root = fixtureDeclarations('a.mjs:b.mjs.json', 'literal /proc')

    expect(procfsDeclarations(root)).toEqual(['a.mjs:b.mjs:literal /proc'])
  })
})
