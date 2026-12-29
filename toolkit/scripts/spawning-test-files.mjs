import { readdirSync, readFileSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import ts from 'typescript'
import { isInvokedDirectly } from '../../plugin/bin/lib/host/entry-guard.mjs'

const ROOT = resolve(import.meta.dirname, '..')
const TEST_ROOTS = ['packages', 'examples/test', 'scripts/test']
// Relative entries are shared spawning helpers: a test that calls one still starts child processes.
const CHILD_PROCESS_MODULES = new Set([
  'child_process', 'node:child_process',
  '../../../test-support/bounded-hook-spawn.mjs', '../../test-support/bounded-hook-spawn.mjs',
  '../../../test-support/suite-lock-admission-fixtures.mjs',
  '../../../test-support/quality-changed-runner.mjs',
  './helpers/launcher-gate-fixtures.mjs',
  './helpers/producer-completion.js',
  './helpers/journal-family-fixture.js',
  './helpers/launcher-fixtures.mjs',
  // Published launch recipes execute shells through these shared lifecycle helpers.
  '../../../scripts/second-opinion-launch-e2e.mjs',
  '../../../scripts/second-opinion-launch-lifecycle.mjs',
  './helpers/pilot-suite-integration.js',
  // Broker protocol integration tests spawn the configured admitter through this entry point.
  '../../../../plugin/bin/lib/host/lane-suite-lock-broker.mjs',
  // Bundler entry points start esbuild's native service, even without a direct spawn import.
  '../src/bundle.js', '../src/cli.js', '../build-bundles.js',
])
const PROCESS_FUNCTIONS = new Set([
  'exec',
  'execFile',
  'execFileSync',
  'execSync',
  'fork',
  'spawn',
  'spawnSync',
  // suite-lock-admission-fixtures.mjs: runs an admission selftest file under node --test.
  'runAdmissionSelftest',
  // quality-changed-runner.mjs: the real CLI invokes Git inside the current process.
  'runQualityFixture',
  'runCli',
  'producerCompletion',
  'journalFamilyFixture',
  'held', 'fresh', 'integrationCases',
  'createSuiteLockBroker',
  'documentedLaunch', 'runShell', 'windowsShortPath',
  'bundleWorkflow', 'main', 'buildDebuggerBundles',
])

// Audited subprocess targets include symlinks, copied scripts, preloads and generated launchers.
// Pin their imports rather than claiming static target inference can follow those runtime paths.
export const boundedHookTestFiles = [
  'packages/build/test/adopt-check-hook.integration.test.ts',
  'packages/build/test/adopt-installer-refactor-pins.integration.test.ts',
  'packages/build/test/adopt-installer.integration.test.ts',
  'packages/build/test/adopt-script-shims.integration.test.ts',
  'packages/build/test/adopt-ssh-sign-retry.test.ts',
  'packages/build/test/adopted-wt-lane-consent-parity.integration.test.ts',
  'packages/build/test/duplicate-pilot-guard.integration.test.ts',
  'packages/build/test/helpers/suite-lock-currency-fixes.selftest.mjs',
  'packages/build/test/sdk-pilot-lifecycle-server.test.ts',
  'packages/build/test/signatures-workflow-step.integration.test.ts',
  'packages/build/test/suite-lock-home.test.ts',
  'packages/build/test/ts-language-server-watches.test.ts',
  'scripts/test/host-entry-guard.test.ts',
]

const NATIVE_SYNC_FUNCTIONS = new Set(['spawnSync', 'execFileSync', 'execSync'])

function isNativeModule(name) {
  // The census also accepts relative bounded-helper paths; the native audit does not.
  return CHILD_PROCESS_MODULES.has(name) && !name.includes('/')
}

function unparenthesized(node) {
  while (node && ts.isParenthesizedExpression(node)) node = node.expression
  return node
}

function loadsNativeModule(node) {
  node = unparenthesized(node)
  if (!node) return false
  if (ts.isAwaitExpression(node)) node = unparenthesized(node.expression)
  if (!ts.isCallExpression(node) || node.arguments.length !== 1 || !ts.isStringLiteral(node.arguments[0])) return false
  const target = unparenthesized(node.expression)
  const loads = target.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(target) && target.text === 'require')
  return loads && isNativeModule(node.arguments[0].text)
}

function isNativeImport(node) {
  if (!ts.isImportDeclaration(node)) return false
  if (!ts.isStringLiteral(node.moduleSpecifier)) return false
  return isNativeModule(node.moduleSpecifier.text) && !!node.importClause && !node.importClause.isTypeOnly
}

function rememberFirstBinding(namespaces, name, node) {
  if (!namespaces.has(name)) namespaces.set(name, node)
}

function nativeNamespaceBindings(source) {
  const namespaces = new Map()
  const visit = (node) => {
    if (isNativeImport(node)) {
      const clause = node.importClause
      if (clause.name) rememberFirstBinding(namespaces, clause.name.text, node)
      if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) rememberFirstBinding(namespaces, clause.namedBindings.name.text, node)
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && loadsNativeModule(node.initializer)) {
      rememberFirstBinding(namespaces, node.name.text, node)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return namespaces
}

function nativeBindingKey(element) {
  const key = element.propertyName ?? element.name
  if (!ts.isComputedPropertyName(key)) return key.text
  return ts.isStringLiteral(key.expression) ? key.expression.text : undefined
}

function destructuresNativeSync(node, namespaces) {
  if (!ts.isVariableDeclaration(node) || !ts.isObjectBindingPattern(node.name) || !node.initializer) return false
  const initializer = unparenthesized(node.initializer)
  const fromNamespace = ts.isIdentifier(initializer) && namespaces.has(initializer.text)
  if (!fromNamespace && !loadsNativeModule(initializer)) return false
  return node.name.elements.some(element => !element.dotDotDotToken
    && NATIVE_SYNC_FUNCTIONS.has(nativeBindingKey(element)))
}

function importsNamedNativeSync(node) {
  if (!isNativeImport(node)) return false
  const bindings = node.importClause.namedBindings
  return bindings && ts.isNamedImports(bindings) && bindings.elements.some(element => !element.isTypeOnly
    && NATIVE_SYNC_FUNCTIONS.has(element.propertyName?.text ?? element.name.text))
}

function nativeCallKey(callee) {
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text
  if (ts.isElementAccessExpression(callee) && ts.isStringLiteral(callee.argumentExpression)) return callee.argumentExpression.text
  return undefined
}

function nativeSyncSite(node, namespaces) {
  if (importsNamedNativeSync(node)) return node
  if (destructuresNativeSync(node, namespaces)) return node
  if (!ts.isCallExpression(node)) return undefined
  const callee = unparenthesized(node.expression)
  if (!NATIVE_SYNC_FUNCTIONS.has(nativeCallKey(callee))) return undefined
  const receiver = unparenthesized(callee.expression)
  if (ts.isIdentifier(receiver)) return namespaces.get(receiver.text)
  if (loadsNativeModule(receiver)) return receiver
  return undefined
}

function embeddedSource(node) {
  if (ts.isStringLiteralLike(node)) return node.text
  if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map(span => `__fixture_expression__${span.literal.text}`).join('')
  return ''
}

export function nativeSynchronousImportLines(source, depth = 0) {
  if (depth > 8) return []
  const parsed = ts.createSourceFile('fixture.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const namespaces = nativeNamespaceBindings(parsed)
  const lines = []
  const visit = (node) => {
    const line = parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1
    const site = nativeSyncSite(node, namespaces)
    if (site) lines.push(parsed.getLineAndCharacterOfPosition(site.getStart(parsed)).line + 1)
    const embedded = embeddedSource(node)
    if (embedded.includes('child_process') && nativeSynchronousImportLines(embedded, depth + 1).length) lines.push(line)
    ts.forEachChild(node, visit)
  }
  visit(parsed)
  return [...new Set(lines)].sort((left, right) => left - right)
}

export function scanNativeHookTestImports(root = ROOT) {
  return boundedHookTestFiles.flatMap(file => nativeSynchronousImportLines(readFileSync(resolve(root, file), 'utf8'))
    .map(line => `${file}:${line}`))
}

function testFilesUnder(directory) {
  const entries = readdirSync(directory, { withFileTypes: true })
  return entries.flatMap((entry) => {
    const path = resolve(directory, entry.name)
    if (entry.isDirectory()) return testFilesUnder(path)
    return entry.isFile() && /\.test\.(ts|mjs)$/.test(entry.name) ? [path] : []
  })
}

// An unawaited import() still counts: a later callback can reuse its name for the resolved module.
function moduleName(node) {
  if (!ts.isCallExpression(node) || node.arguments.length !== 1) return undefined
  const argument = node.arguments[0]
  if (!ts.isStringLiteral(argument) || !CHILD_PROCESS_MODULES.has(argument.text)) return undefined
  if (node.expression.kind === ts.SyntaxKind.ImportKeyword) return argument.text
  if (ts.isIdentifier(node.expression) && node.expression.text === 'require') return argument.text
  return undefined
}

function collectNamedImportBindings(bindings, direct) {
  for (const element of bindings.elements) {
    if (!element.isTypeOnly && PROCESS_FUNCTIONS.has(element.propertyName?.text ?? element.name.text)) direct.add(element.name.text)
  }
}

function isValueNamespaceImport(clause) {
  return clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings) && !clause.isTypeOnly
}

function collectClauseBindings(clause, direct, namespaces) {
  if (clause?.isTypeOnly) return
  if (clause?.name && !clause.isTypeOnly) namespaces.add(clause.name.text)
  if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
    collectNamedImportBindings(clause.namedBindings, direct)
  } else if (isValueNamespaceImport(clause)) {
    namespaces.add(clause.namedBindings.name.text)
  }
}

function collectImportedBindings(node, direct, namespaces) {
  if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && CHILD_PROCESS_MODULES.has(node.moduleSpecifier.text)) {
    const clause = node.importClause
    collectClauseBindings(clause, direct, namespaces)
  }
  if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference)) {
    const module = node.moduleReference.expression
    if (module && ts.isStringLiteral(module) && CHILD_PROCESS_MODULES.has(module.text)) namespaces.add(node.name.text)
  }
}

function unwrapInitializer(node) {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)
    || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node)
    || ts.isTypeAssertionExpression(node)) node = node.expression
  return node
}

function isPromiseResolve(node) {
  return ts.isCallExpression(node) && node.arguments.length === 1
    && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'resolve'
    && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === 'Promise'
}

// `await`, and `Promise.resolve(...)` around a module load, still yield the module.
function moduleInitializer(node) {
  let current = unwrapInitializer(node)
  for (;;) {
    if (ts.isAwaitExpression(current)) current = unwrapInitializer(current.expression)
    else if (isPromiseResolve(current)) current = unwrapInitializer(current.arguments[0])
    else return current
  }
}

function bindingPropertyName(node) {
  if (ts.isComputedPropertyName(node)) {
    return ts.isStringLiteralLike(node.expression) ? node.expression.text : undefined
  }
  return ts.isIdentifier(node) || ts.isStringLiteral(node) ? node.text : undefined
}

function resolveNamespaceDestructurings(sourceFile, namespaces, collectNamedBindings) {
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && node.initializer) {
      const initializer = unwrapInitializer(node.initializer)
      if (ts.isIdentifier(initializer) && namespaces.has(initializer.text)) collectNamedBindings(node.name)
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
}

function collectBindings(sourceFile) {
  const direct = new Set()
  const namespaces = new Set()

  const collectNamedBindings = (bindings) => {
    if (!ts.isObjectBindingPattern(bindings)) return
    for (const element of bindings.elements) {
      if (element.dotDotDotToken) continue
      const imported = bindingPropertyName(element.propertyName ?? element.name)
      if (PROCESS_FUNCTIONS.has(imported) && ts.isIdentifier(element.name)) direct.add(element.name.text)
    }
  }

  const visit = (node) => {
    collectImportedBindings(node, direct, namespaces)
    if (ts.isVariableDeclaration(node) && node.initializer) {
      const initializer = moduleInitializer(node.initializer)
      if (moduleName(initializer)) {
        if (ts.isIdentifier(node.name)) namespaces.add(node.name.text)
        else collectNamedBindings(node.name)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  resolveNamespaceDestructurings(sourceFile, namespaces, collectNamedBindings)
  return { direct, namespaces }
}

function isProcessCall(node, direct, namespaces) {
  if (!ts.isCallExpression(node)) return false
  const callee = unparenthesized(node.expression)
  if (ts.isIdentifier(callee)) return direct.has(callee.text)
  if (!PROCESS_FUNCTIONS.has(nativeCallKey(callee))) return false
  const receiver = unparenthesized(callee.expression)
  return ts.isIdentifier(receiver) && namespaces.has(receiver.text)
}

function spawnsProcess(path) {
  const source = readFileSync(path, 'utf8')
  const sourceFile = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const { direct, namespaces } = collectBindings(sourceFile)
  let found = false
  const visit = (node) => {
    if (found) return
    if (isProcessCall(node, direct, namespaces) || integrationLauncherCall(node)) found = true
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return found
}

function integrationLauncherCall(node) {
  return ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'integrationCases'
}

export function scanSpawningTestFiles(root = ROOT) {
  return TEST_ROOTS.flatMap((directory) => testFilesUnder(resolve(root, directory)))
    // Standalone Node tests run through wrappers, including those spawning through shared helpers.
    .filter((path) => standaloneProcessTest(path) || spawnsProcess(path))
    .map((path) => relative(root, path).replaceAll('\\', '/'))
    .sort()
}

function standaloneProcessTest(path) {
  if (!path.endsWith('.node.test.mjs')) return false
  const source = readFileSync(path, 'utf8')
  // These explicit in-process hosts do not launch children, even when their cases model a child.
  return !unitLauncherSource(source)
}

function unitLauncherSource(source) {
  return /from ['"]\.\/helpers\/launcher-(?:unit-fixtures|cases)\.mjs['"]/.test(source) && !source.includes('await integrationCases()')
}

// Resolve the scheduling population from this checkout, so independent test additions never
// edit a generated array. Keep this below scanner constants used during the initial scan.
export const spawningTestFiles = scanSpawningTestFiles()

export function checkSpawningTestFiles(root = ROOT, entries = spawningTestFiles) {
  const found = scanSpawningTestFiles(root)
  const configured = new Set(entries)
  const missing = found.filter((path) => !configured.has(path))
  const stale = entries.filter((path) => !found.includes(path))
  return { found, missing, stale }
}

if (isInvokedDirectly(import.meta.url)) {
  const result = checkSpawningTestFiles()
  if (process.argv.includes('--check')) {
    if (result.missing.length || result.stale.length) {
      if (result.missing.length) process.stderr.write(`Process-spawning tests missing from the scheduling policy:\n${result.missing.join('\n')}\n`)
      if (result.stale.length) process.stderr.write(`Stale scheduling-policy entries:\n${result.stale.join('\n')}\n`)
      process.exitCode = 1
    }
  } else {
    process.stdout.write(`${result.found.join('\n')}\n`)
  }
}
