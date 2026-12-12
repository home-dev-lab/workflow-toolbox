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
])

// This is the scheduling-policy boundary. `--check` makes additions fail until
// this complete, mechanically generated population is accepted in one pass.
export const spawningTestFiles = [
  'examples/test/dev-implement-plugin-root-resolution.test.ts',
  'packages/build/test/actionability-bounded-refresh.test.ts',
  'packages/build/test/admission-containment.test.ts',
  'packages/build/test/admission-descriptor-output.test.ts',
  'packages/build/test/actionability-gate.test.ts',
  'packages/build/test/actionability-planka-producer.test.ts',
  'packages/build/test/admission-containment.integration.test.ts',
  'packages/build/test/admission-descriptor-output.integration.test.ts',
  'packages/build/test/admission-snapshot.test.ts',
  'packages/build/test/adopt-agents-overlap.test.ts',
  'packages/build/test/adopt-audit-overlap.test.ts',
  'packages/build/test/adopt-changelog-span-cli.test.ts',
  'packages/build/test/adopt-check-hook.test.ts',
  'packages/build/test/adopt-installer-characterization.test.ts',
  'packages/build/test/adopt-installer-refactor-pins.test.ts',
  'packages/build/test/adopt-installer.test.ts',
  'packages/build/test/adopt-migrate-dry-run.test.ts',
  'packages/build/test/adopt-script-shims.test.ts',
  'packages/build/test/adopt-ssh-sign-retry.test.ts',
  'packages/build/test/adopted-wt-lane-consent-parity.test.ts',
  'packages/build/test/agent-definition-guard-unresolved.test.ts',
  'packages/build/test/artifact-server-context-hook.integration.test.ts',
  'packages/build/test/artifact-server.test.ts',
  'packages/build/test/autonomy-watch.test.ts',
  'packages/build/test/bounded-hook-spawn.test.ts',
  'packages/build/test/cache-keepalive.test.ts',
  'packages/build/test/cancelled-call-relay-guard-hook.test.ts',
  'packages/build/test/changelog-skill.integration.test.ts',
  'packages/build/test/changelog-union-merge.integration.test.ts',
  'packages/build/test/changeset-gate.integration.test.ts',
  'packages/build/test/claimed-test-check.test.ts',
  'packages/build/test/claude-config-isolation.test.ts',
  'packages/build/test/claude-executor.test.ts',
  'packages/build/test/cli-bundle-smoke.test.ts',
  'packages/build/test/cli-help-flag-value.test.ts',
  'packages/build/test/cli-help.test.ts',
  'packages/build/test/cli.test.ts',
  'packages/build/test/clock-cli.integration.test.ts',
  'packages/build/test/command-repeat-check.test.ts',
  'packages/build/test/commit-chain-lexer-property.test.ts',
  'packages/build/test/commit-signature-check.test.ts',
  'packages/build/test/concurrent-test-guard-hook.test.ts',
  'packages/build/test/cross-os-step-outcomes.integration.test.ts',
  'packages/build/test/cross-os-workflow.test.ts',
  'packages/build/test/crossos-dispatch.test.ts',
  'packages/build/test/deep-grounding.test.ts',
  'packages/build/test/duplicate-pilot-guard.test.ts',
  'packages/build/test/endpoint-relay-parity.test.ts',
  'packages/build/test/endpoint-relay.integration.test.ts',
  'packages/build/test/env-prerequisite-drift-hook.test.ts',
  'packages/build/test/frontmatter-consumers-round3.test.ts',
  'packages/build/test/frontmatter-round3.test.ts',
  'packages/build/test/frontmatter-round4.test.ts',
  'packages/build/test/frozen-fidelity-bundle.integration.test.ts',
  'packages/build/test/gate-evidence-guard.test.ts',
  'packages/build/test/git-commit-backtick-guard-hook.test.ts',
  'packages/build/test/git-config-isolation.integration.test.ts',
  'packages/build/test/guard-deny-delivery.test.ts',
  'packages/build/test/guard-journal-family.test.ts',
  'packages/build/test/guard-journal-test-isolation.test.ts',
  'packages/build/test/guard-journal.test.ts',
  'packages/build/test/guard-observe-mode.integration.test.ts',
  'packages/build/test/guard-recurrence-hook.test.ts',
  'packages/build/test/held-processes.integration.test.ts',
  'packages/build/test/helpers/git-guard.integration.test.ts',
  'packages/build/test/history-skip-default.integration.test.ts',
  'packages/build/test/hook-specific-output-event-family.test.ts',
  'packages/build/test/host-adapter.contract.test.ts',
  'packages/build/test/host-procfs-hook-loader.test.ts',
  'packages/build/test/intake-triage.test.ts',
  'packages/build/test/isolated-spawn-report-path-hook.test.ts',
  'packages/build/test/jdtls-launcher.integration.test.ts',
  'packages/build/test/label-intent-producer-hook.test.ts',
  'packages/build/test/lane-activity-cli.integration.test.ts',
  'packages/build/test/lane-consent-check.test.ts',
  'packages/build/test/lane-consent-cli.test.ts',
  'packages/build/test/lane-consent-gate.integration.test.ts',
  'packages/build/test/lane-egress-proxy.test.ts',
  'packages/build/test/lane-gate-section.test.ts',
  'packages/build/test/lane-host-state.integration.test.ts',
  'packages/build/test/lane-launch-admission.test.ts',
  'packages/build/test/lane-postdiff-check-cli.integration.test.ts',
  'packages/build/test/lane-probe.integration.test.ts',
  'packages/build/test/lane-queue-deadline.test.ts',
  'packages/build/test/lane-queue-wait-real.test.ts',
  'packages/build/test/lane-sandbox-git-history.integration.test.ts',
  'packages/build/test/lane-sandbox.test.ts',
  'packages/build/test/lane-saturation-hook.test.ts',
  'packages/build/test/launcher-delivery.integration.test.mjs',
  'packages/build/test/launcher-emitters.node.test.mjs',
  'packages/build/test/launcher-gates.node.test.mjs',
  'packages/build/test/launcher-journal-append.integration.test.mjs',
  'packages/build/test/launcher-journal.integration.test.mjs',
  'packages/build/test/launcher-maildir.integration.test.mjs',
  'packages/build/test/launcher-review.integration.test.mjs',
  'packages/build/test/launcher-routing.test.ts',
  'packages/build/test/launcher-wait.node.test.mjs',
  'packages/build/test/lesson-harvest-hook.test.ts',
  'packages/build/test/lesson-harvest.test.ts',
  'packages/build/test/lifecycle-phase-identity.test.ts',
  'packages/build/test/lifecycle-recovery.test.ts',
  'packages/build/test/live-config-tree-guard-hook.integration.test.ts',
  'packages/build/test/liveness-cli.integration.test.ts',
  'packages/build/test/loaded-version-cli.test.ts',
  'packages/build/test/main-guard-hook.integration.test.ts',
  'packages/build/test/memory-index-check.test.ts',
  'packages/build/test/merge-chain-guard-hook.test.ts',
  'packages/build/test/merge-target-guard-hook.test.ts',
  'packages/build/test/missing-package-script-guard-hook.test.ts',
  'packages/build/test/model-fallback-cache.test.ts',
  'packages/build/test/model-fallback.test.ts',
  'packages/build/test/no-real-deps.test.ts',
  'packages/build/test/observer-pairing-cli.integration.test.ts',
  'packages/build/test/observer-pairing-guard-hook.test.ts',
  'packages/build/test/opencode-admission.test.ts',
  'packages/build/test/opencode-envelope-each-source.test.ts',
  'packages/build/test/opencode-envelope-reap.integration.test.ts',
  'packages/build/test/opencode-plugin-root-resolution.integration.test.ts',
  'packages/build/test/opencode-skill-fence-paths.test.ts',
  'packages/build/test/opencode-skill-fence.integration.test.ts',
  'packages/build/test/opencode-skill-fence.test.ts',
  'packages/build/test/opencode-verifier-entry.test.ts',
  'packages/build/test/orchestrator-core.test.ts',
  'packages/build/test/outbound-guard-hooks.integration.test.ts',
  'packages/build/test/owned-lane-process.integration.test.ts',
  'packages/build/test/pgrep-env-dump-guard-hook.test.ts',
  'packages/build/test/pilot-card-reconcile.test.ts',
  'packages/build/test/pilot-decision-store.test.ts',
  'packages/build/test/pilot-guard.test.ts',
  'packages/build/test/pilot-model-config.test.ts',
  'packages/build/test/pilot-runner.test.ts',
  'packages/build/test/piped-gate-exit-code-guard-hook.test.ts',
  'packages/build/test/pipestatus-bash-only-guard-hook.test.ts',
  'packages/build/test/plugin-data-dir.test.ts',
  'packages/build/test/plugin-eval-gate.test.ts',
  'packages/build/test/plugin-hook-crash-safety.test.ts',
  'packages/build/test/plugin-hook-paths.test.ts',
  'packages/build/test/plugin-hook-registration-drift.test.ts',
  'packages/build/test/plugin-hooks.test.ts',
  'packages/build/test/plugin-host-validate.integration.test.ts',
  'packages/build/test/plugin-integration.test.ts',
  'packages/build/test/plugin-version-changelog.integration.test.ts',
  'packages/build/test/pr-review-lock-enumeration.test.ts',
  'packages/build/test/prior-art-index.test.ts',
  'packages/build/test/prior-art-launch-guard-hook.test.ts',
  'packages/build/test/private-id-sweep.integration.test.ts',
  'packages/build/test/probe-claim-guard-hook.test.ts',
  'packages/build/test/propagation-reminder-hook.test.ts',
  'packages/build/test/push-guard-hook.test.ts',
  'packages/build/test/push-scope-check.test.ts',
  'packages/build/test/quality-changed-runner.test.ts',
  'packages/build/test/quality-changed.integration.test.ts',
  'packages/build/test/queue-gate-marker-expiry.test.ts',
  'packages/build/test/queue-not-empty-gate.integration.test.ts',
  'packages/build/test/quota-probe-token.test.ts',
  'packages/build/test/quota-watch-account-cache.test.ts',
  'packages/build/test/quota-watch-no-subscription.test.ts',
  'packages/build/test/quota-watch-plan-windows.test.ts',
  'packages/build/test/quota-watch-route.integration.test.ts',
  'packages/build/test/quota-watch-single-instance.test.ts',
  'packages/build/test/remedy-quote.integration.test.ts',
  'packages/build/test/report-findings-check.test.ts',
  'packages/build/test/repository-files.integration.test.ts',
  'packages/build/test/repository-instructions.integration.test.ts',
  'packages/build/test/right-sized-spawn-guard-hook.test.ts',
  'packages/build/test/rm-critical-path-guard-hook.integration.test.ts',
  'packages/build/test/rule-convention-guard.test.ts',
  'packages/build/test/rule-edit-horizon-hook.test.ts',
  'packages/build/test/rule-narrative-hook.test.ts',
  'packages/build/test/rule-narrative-split.test.ts',
  'packages/build/test/rules-manifest.test.ts',
  'packages/build/test/run-cost.test.ts',
  'packages/build/test/run-gate.integration.test.ts',
  'packages/build/test/script-parity.integration.test.ts',
  'packages/build/test/sdk-pilot-lifecycle-full.integration.test.ts',
  'packages/build/test/sdk-pilot-lifecycle-server.test.ts',
  'packages/build/test/second-opinion-admission.test.ts',
  'packages/build/test/second-opinion-snapshot-bounds.integration.test.ts',
  'packages/build/test/second-opinion.integration.test.ts',
  'packages/build/test/secret-guard-native-helpers.test.ts',
  'packages/build/test/server-process-title.test.ts',
  'packages/build/test/service-watch.test.ts',
  'packages/build/test/session-env-dedup-hook.integration.test.ts',
  'packages/build/test/session-role.test.ts',
  'packages/build/test/session-start-duplicate-hooks.test.ts',
  'packages/build/test/shipped-deep-search.test.ts',
  'packages/build/test/shipped-private-plugins.test.ts',
  'packages/build/test/shipped-rule-splits.test.ts',
  'packages/build/test/shipped-rules-on-demand.test.ts',
  'packages/build/test/signature-exception-installed.test.ts',
  'packages/build/test/signatures-workflow-step.integration.test.ts',
  'packages/build/test/skill-size-check.test.ts',
  'packages/build/test/spawn-capability-guard-hook.test.ts',
  'packages/build/test/spawn-guards.test.ts',
  'packages/build/test/stale-date-guard.test.ts',
  'packages/build/test/standing-authorizations.test.ts',
  'packages/build/test/stray-tool-markup-guard-hook.integration.test.ts',
  'packages/build/test/suite-lease-bypass.test.ts',
  'packages/build/test/suite-lock-admission.test.ts',
  'packages/build/test/suite-lock-broker.test.ts',
  'packages/build/test/suite-lock-bypass-guard-hook.test.ts',
  'packages/build/test/suite-lock-direct-run.test.ts',
  'packages/build/test/suite-lock-exclusive.test.ts',
  'packages/build/test/suite-lock-home.test.ts',
  'packages/build/test/suite-lock-journal.test.ts',
  'packages/build/test/suite-lock-levels.test.ts',
  'packages/build/test/suite-lock-light-scope.test.ts',
  'packages/build/test/suite-lock-offload.test.ts',
  'packages/build/test/suite-lock-operator-barrier.test.ts',
  'packages/build/test/suite-lock-park.test.ts',
  'packages/build/test/suite-lock-priority.test.ts',
  'packages/build/test/suite-lock-rank.test.ts',
  'packages/build/test/suite-lock-replace.test.ts',
  'packages/build/test/suite-lock-resources.integration.test.ts',
  'packages/build/test/suite-lock-stale-client.test.ts',
  'packages/build/test/suite-lock-static-nesting.test.ts',
  'packages/build/test/suite-lock-static.test.ts',
  'packages/build/test/suite-lock-terminal-review.test.ts',
  'packages/build/test/suite-lock-terminal.test.ts',
  'packages/build/test/suite-lock.test.ts',
  'packages/build/test/test-orphan-reaper.test.ts',
  'packages/build/test/ts-language-server-cpu-r2.test.ts',
  'packages/build/test/ts-language-server-cpu.test.ts',
  'packages/build/test/ts-language-server-idle-host.test.ts',
  'packages/build/test/ts-language-server-idle.test.ts',
  'packages/build/test/ts-language-server-launcher.test.ts',
  'packages/build/test/ts-language-server-watches.test.ts',
  'packages/build/test/unquoted-tool-glob-guard-hook.test.ts',
  'packages/build/test/var-colon-modifier-guard-hook.test.ts',
  'packages/build/test/verdict-cap-check.test.ts',
  'packages/build/test/verifier-cli-guard-envelope-phase.test.ts',
  'packages/build/test/wake-floor-in-flight.test.ts',
  'packages/build/test/wake-floor.integration.test.ts',
  'packages/build/test/wave-facts.integration.test.ts',
  'packages/build/test/what-is-running-render-props.test.ts',
  'packages/build/test/what-is-running.test.ts',
  'packages/build/test/work-journal-cli.test.ts',
  'packages/build/test/worktree-remove-board-id.integration.test.ts',
  'packages/build/test/worktree-sweep-holders.test.ts',
  'packages/build/test/worktree-sweep-hooks.test.ts',
  'packages/build/test/worktree-sweep-report.test.ts',
  'packages/build/test/wt-config.test.ts',
  'packages/build/test/wt-lane-all-429-review.node.test.mjs',
  'packages/build/test/wt-lane-all-429.test.ts',
  'packages/build/test/wt-lane-helpers.integration.test.ts',
  'packages/build/test/wt-lane-integrate.test.ts',
  'packages/build/test/wt-lane-launcher.test.ts',
  'packages/build/test/wt-lane-orphan-watch.test.ts',
  'packages/build/test/wt-lane-wait.integration.test.ts',
  'packages/build/test/wt-pilot-fidelity.integration.test.ts',
  'packages/build/test/wt-shipped-twin-check-hook.test.ts',
  'packages/build/test/zsh-word-split-guard-hook.test.ts',
  'packages/debugger/test/observe-entrypoints.test.ts',
  'packages/debugger/test/stop-hook.integration.test.ts',
  'packages/patterns/test/provenance-gate.test.ts',
  'scripts/test/child-process-coverage-cleanup.integration.test.ts',
  'scripts/test/child-process-coverage.test.ts',
  'scripts/test/citation-marker-check.test.ts',
  'scripts/test/git-ignored-inputs.test.ts',
  'scripts/test/host-entry-guard.test.ts',
  'scripts/test/label-intent-lens.test.ts',
  'scripts/test/lint-scope-review.test.ts',
  'scripts/test/lint-scope.test.ts',
  'scripts/test/process-enumeration-load.integration.test.ts',
  'scripts/test/report-contract-lens.test.ts',
  'scripts/test/spawning-test-files.test.ts',
  'scripts/test/suite-under-load.test.ts',
  'scripts/test/wt-observer.test.ts',
  'scripts/test/wt-wake-channel.test.ts',
]

// Audited subprocess targets include symlinks, copied scripts, preloads and generated launchers.
// Pin their imports rather than claiming static target inference can follow those runtime paths.
export const boundedHookTestFiles = [
  'packages/build/test/adopt-ssh-sign-retry.test.ts',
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

export function checkSpawningTestFiles(root = ROOT) {
  const found = scanSpawningTestFiles(root)
  const configured = new Set(spawningTestFiles)
  const missing = found.filter((path) => !configured.has(path))
  const stale = spawningTestFiles.filter((path) => !found.includes(path))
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
