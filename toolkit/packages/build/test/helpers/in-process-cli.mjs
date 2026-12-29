import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

// Cache text only: every invocation still reads its source and creates a private VM.
const compiled = new Map()

function compile(filename, input) {
  const cached = compiled.get(filename)
  if (cached?.input === input) return cached.code
  const code = ts.transpileModule(input, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }, transformers: { before: [renameRequire] } }).outputText
  compiled.set(filename, { input, code })
  return code
}

function renameRequire(context) {
  const visit = node => {
    if (ts.isIdentifier(node) && node.text === 'require') return context.factory.createIdentifier('moduleRequire')
    if (ts.isCatchClause(node) && node.variableDeclaration && ts.isIdentifier(node.variableDeclaration.name)) {
      const name = node.variableDeclaration.name
      const guard = context.factory.createIfStatement(context.factory.createBinaryExpression(name, ts.SyntaxKind.EqualsEqualsEqualsToken,
        context.factory.createIdentifier('__fixtureExit')), context.factory.createThrowStatement(name))
      return context.factory.updateCatchClause(node, node.variableDeclaration,
        context.factory.updateBlock(node.block, [guard, ...node.block.statements.map(statement => ts.visitNode(statement, visit))]))
    }
    return ts.visitEachChild(node, visit, context)
  }
  return node => ts.visitNode(node, visit)
}


/** Execute the complete entry module, with explicit imports and a private process object. */
export function inProcessCli(url, { args = [], modules, globals = {}, env = {}, platform = 'linux', source, cwd = '/fixture' }) {
  const filename = fileURLToPath(url)
  const input = (source ?? readFileSync(url, 'utf8'))
    .replaceAll('import.meta.url', JSON.stringify(String(url)))
    .replaceAll('import.meta.dirname', JSON.stringify(dirname(filename)))
  const code = compile(filename, input)
  const result = { status: 0, stdout: '', stderr: '', exports: {} }
  const stopped = Object.assign(new Error('fixture process exited'), { fixtureExit: true })
  const process = {
    get exitCode() { return result.status }, set exitCode(value) { result.status = value },
    argv: ['node', filename, ...args], env, platform, pid: 41, ppid: 7, execPath: '/fixture/node',
    cwd: () => cwd,
    stdout: { write: value => { result.stdout += value } },
    stderr: { write: value => { result.stderr += value } },
    exit: status => { result.status = status; throw stopped },
  }
  const require = name => {
    if (!Object.hasOwn(modules, name)) throw new Error(`unprovided import: ${name}`)
    return modules[name]
  }
  try { runInNewContext(code, { exports: result.exports, require, moduleRequire: require, process, Buffer, Error, __fixtureExit: stopped, ...globals }, { filename }) }
  catch (error) { if (error !== stopped) throw error }
  return result
}
