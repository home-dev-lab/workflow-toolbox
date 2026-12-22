// Integration purpose: inspect actual shipped consumers for duplicated parsing and shared-parser wiring.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { expect, it } from 'vitest'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const consumers = ['plugin/bin/lib/orchestrator-runner-core.mjs', 'toolkit/scripts/pickable-cards.ts', 'toolkit/scripts/card-hygiene-lens.ts']

function regexLiterals(file: string, source: string): string[] {
  const found: string[] = []
  const visit = (node: ts.Node): void => {
    if (node.kind === ts.SyntaxKind.RegularExpressionLiteral) found.push(node.getText())
    ts.forEachChild(node, visit)
  }
  visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS))
  return found
}

it('control: the scan finds the parsing the consumers used to carry', () => {
  const removed = 'const DEPENDS_ON = /depends-on\\s*:([^\\r\\n]*)/gi\nconst lines = text.filter((line) => /^\\s*Depends-on:/i.test(line))'
  expect(regexLiterals('removed.ts', removed).filter((literal) => /depends-on/i.test(literal))).toHaveLength(2)
})

it.each(consumers)('%s has no regex literal matching depends-on and imports the shipped parser', (file) => {
  const source = readFileSync(join(root, file), 'utf8')
  expect(regexLiterals(file, source).filter((literal) => /depends-on/i.test(literal))).toEqual([])
  expect(source).toMatch(/from '[./]*(?:plugin\/bin\/lib\/)?depends-on-parser\.mjs'/)
})
