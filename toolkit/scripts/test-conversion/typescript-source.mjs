import ts from 'typescript'

function erase(chars, start, end) {
  for (let index = start; index < end; index++) {
    if (!['\n', '\r'].includes(chars[index])) chars[index] = ' '
  }
}

function typeOnly(node) {
  return ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node) ||
    (ts.isImportDeclaration(node) && node.importClause?.isTypeOnly) ||
    (ts.isExportDeclaration(node) && node.isTypeOnly)
}

function eraseTypeImport(node, source, chars) {
  if (!ts.isImportSpecifier(node) || !node.isTypeOnly) return
  let end = node.end
  while (/\s/.test(source[end] ?? '') && end < source.length) end++
  if (source[end] === ',') end++
  erase(chars, node.getStart(), end)
}

function eraseAnnotations(node, chars) {
  if (node.type && !ts.isTypeNode(node)) erase(chars, node.type.pos - 1, node.type.end)
  for (const list of [node.typeArguments, node.typeParameters]) {
    if (list?.length) erase(chars, list.pos - 1, list.end + 1)
  }
}

// Parse, never execute. Blanking syntax preserves the original evidence coordinates.
export function runtimeSource(source) {
  const syntax = ts.createSourceFile('input.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const chars = source.split('')
  function visit(node) {
    if (typeOnly(node)) { erase(chars, node.getStart(), node.end); return }
    if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) {
      erase(chars, node.expression.end, node.end)
      visit(node.expression)
      return
    }
    eraseTypeImport(node, source, chars)
    eraseAnnotations(node, chars)
    ts.forEachChild(node, visit)
  }
  visit(syntax)
  return chars.join('')
}
