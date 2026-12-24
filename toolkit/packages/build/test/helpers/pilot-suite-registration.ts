import { afterEach as vitestAfterEach, beforeEach as vitestBeforeEach, describe as vitestDescribe, it as vitestIt } from 'vitest'

// Exact titles keep the split auditable without changing any legacy registration callback.
export const runnerIntegrations: Record<string, string> = {
  'has no up-front lane-consent refusal path': 'Audits the actual shipped CLI source for retired consent code.',
  'documents lifecycle-only lane delegation in the adopted contract': 'Audits the shipped contract and runner documentation.',
  'keeps the adopted contract under 6 KB': 'Measures the actual shipped contract and installer declaration.',
  'tells pilots that lifecycle transitions name the phase being left': 'Audits the shipped authoritative contract text.',
  'keeps the two escalation limits a contract compression once dropped': 'Audits the shipped escalation contract.',
  'tells pilots the exact same-line E2E report format': 'Audits the shipped report-format contract.',
  'records the launching session id and replaces an existing env log': 'The real CLI must propagate its launcher environment into the host-owned log.',
  'parses required arguments and refuses absent card, bad timeout, and malformed profile env': 'This mixed legacy case also asserts the native CLI exit status and stderr.',
  'rejects the removed lane-silence option and omits it from usage': 'This mixed legacy case also verifies the usage printed by the native CLI.',
  'refuses relaunch on an interrupted lifecycle with one complete reset remedy': 'The emitted human recovery command is executed by native Node to prove evidence preservation.',
  'parses --archive-root as an absolute path and defaults the archive root to the checkout that owns the worktree': 'The owning checkout is obtained from native Git worktree metadata.',
  'anchors the zod fixture at the declared SDK install, not at the test file': 'This is a Node package-layout interoperability contract for the installed SDK.',
  'resolves the SDK from the target project before plugin data': 'The case verifies Node resolution against two actual package layouts.',
  'resolves the SDK from CLAUDE_PLUGIN_DATA after the target project': 'The case verifies Node resolution from the plugin-data package layout.',
  'freezes an external SDK entry and enumerates every package file its fixture loads': 'Node export resolution and transitive package-file enumeration are the subject.',
  'refuses to start when the only SDK install is inside the writer worktree': 'The resolved native package path, including a directory alias, is the subject.',
  'resolves the SDK from the global npm root after local candidates': 'The global package layout is passed to native Node resolution.',
  'refuses an SDK below 0.3.280 and gives a floor-bearing install remedy': 'The version is read from the package found by native Node resolution.',
  'keeps the development toolkit install ahead of project dependencies': 'The installed toolkit dependency layout is the subject of the precedence contract.',
  'ignores a CLAUDE_PLUGIN_DATA that belongs to another plugin, for resolution and for the remedy': 'The native resolver must not load an otherwise resolvable foreign package.',
  'refuses unresolved SDK installs with the exact global or plugin-data one-line remedy': 'The missing-package result must agree with native Node resolution.',
  'exits with code 1 after a refused initialization receipt even when the SDK leaves a handle alive': 'Only a real Node process can prove exit while an SDK-owned handle remains open.',
  'starts SDK resolution from an installed plugin using an external operator-selected SDK': 'The copied installed plugin and native module loader are the interoperability boundary.',
  'refuses forbidden tools through a real SDK query without shadowing canUseTool': 'The actual SDK permission transport, rather than the authorization callback alone, is the subject.',
  'measures wildcard-first Glob and Grep matches through an in-worktree symlink with a real SDK query': 'The actual SDK filesystem tool transport and wildcard traversal are the subject.',
}

export const lifecycleIntegrations: Record<string, string> = {
  'SDK literal staging lock: sanitizes inherited %s': 'Native Git pathspec interpretation under each inherited selector is the subject.',
  'SDK dirty preflight lock: refuses %s changes with paths and a remedy': 'Native Git must distinguish tracked worktree and staged changes.',
  'SDK dirty preflight lock: allows only untracked owner files': 'Native Git untracked status must remain distinct from tracked/index modifications.',
  'SDK staging recovery lock: resets a partially mutated index and retries the same selection after %s fails': 'A partially mutated native Git index must be restored and reused.',
  'SDK residual status lock: checks first completion and %s recovery': 'Native Git commit and HEAD recovery must not create a second commit.',
  'SDK exclusion identity lock: records modified/deleted drafts and an ignored file made visible': 'Native Git visibility and native file identity jointly determine the delivered tree.',
  'SDK ignored exclusion lock: changed ignored baseline files produce no exclusion record or log': 'Native Git ignore semantics must exclude a changed ignored baseline file.',
  'SDK artefact path lock: refuses a modified pre-existing declared delivery': 'The report transaction checks native Git selection against native baseline file identity.',
  'SDK shared selection lock: neither the review index nor prospective patch contains %s owner drafts': 'The native alternate index and prospective Git patch must use the same selection.',
  'SDK renamed draft lock: excludes an owner %s under its new name from every delivery': 'Native inode identity must survive renames across Git index/ignore states.',
  'SDK renamed declared draft lock: refuses owner delivery through ignored artefact read-back': 'Native rename identity and Git ignore handling must agree at report publication.',
  'SDK new inode lock: selects a renamed draft replaced through an atomic editor save': 'An actual atomic replacement must have a new native inode for Git selection.',
  'SDK force-staged ignored lock: preserves new staged ignored delivery in review and report': 'Native force-add and alternate-index behavior are the subject.',
  'SDK current gate set lock: report refuses a newly required quality receipt through %s declaration': 'Git tree signatures must stay unchanged for native ignored/symlink target edits.',
  'SDK empty selection lock: preserves excluded paths without index mutation': 'A real empty Git commit and index must remain untouched by an empty selection.',
  'SDK staged rename lock: review and delivery both remove the original tracked name': 'Native staged rename deletion must survive alternate-index construction and commit.',
  'SDK selective staging lock: leaves owner drafts untracked while committing run changes literally': 'Native Git must stage literal unusual names without consuming owner drafts.',
  'SDK failed VERIFY refuses newly required quality evidence even with a red test and unchanged tree': 'Native Git ignore rules keep a new quality declaration outside the tree signature.',
  'ambiguous routed creation crosses the lifecycle server and HTTP endpoint after a committed socket drop': 'The actual HTTP socket drops after committing a remote operation.',
  'the emulated lane process reader classifies an exited, unreaped child as gone [zombie made through /proc]': 'A kernel zombie and its native process-table observation are the subject.',
  'keeps the launch snapshot for a genuine pilot decision timeout [fixture records identity from Linux /proc]': 'The snapshot must outlive an actual supervised detached worker timeout.',
  'tells a timed-out pilot to use lifecycle control and keeps the shell remedy for a human [fixture records identity from Linux /proc]': 'A native supervised worker supplies the owner-bound timeout receipt.',
  'abandons a real timed-out pilot lane through lifecycle control and reruns with a fresh owner-bound lane [requires POSIX and host user namespace]': 'The shipped launcher/control processes must abandon and replace an actual worker.',
  'derives the lifecycle wait from a real worker timeout recorded after delayed preflight [requires POSIX and host user namespace]': 'The actual worker timeout starts after real launcher preflight completes.',
  'does not terminate a live real worker while its timeout evidence scan is still completing [requires POSIX SIGSTOP/SIGCONT and host user namespace]': 'Native SIGSTOP/SIGCONT controls the real worker during its evidence scan.',
  'does not accept a reused worker pid with different argv as live lane evidence': 'Native process argv must reject a PID whose identity differs from the recorded worker.',
  'returns an actionable TIMEOUT without killing a matching worker when the record is unreadable': 'Native worker liveness must survive unavailable supervision metadata.',
  'returns actionable TIMEOUT and kills nothing while a matching worker remains running past transition due [fixture records identity from Linux /proc]': 'Native worker identity is checked after its supervision transition deadline.',
  'waits for the receipt while a matching worker finishes after its child exits': 'Kernel child exit and real worker finalization are deliberately observed separately.',
  'returns TIMEOUT naming a surviving child when the worker is gone [fixture records Linux argv identity]': 'An actual orphan child must remain attributable after its worker exits.',
  'returns TIMEOUT unknown and retains the snapshot off Linux': 'The platform-emulated reader observes an actual native process.',
  'returns EXIT=missing without terminating an unsupervised launcher': 'An actual unsupervised process must remain alive after missing receipt detection.',
  'waits for a detached launcher to write its terminal marker before attesting': 'A real detached process must write its terminal marker after launcher exit.',
  'accepts a real-git report transaction with a tracked file deleted before the gates': 'Native Git deletion must survive the complete report transaction.',
  'closes an ignored-only delivery by reading back its declared artefact and recording its digest': 'A native Git transaction with no selected change must still archive its declared ignored artifact.',
  'refuses an ignored-only delivery whose declared artefact is missing and names its path': 'The native no-change Git transaction must refuse an absent artifact.',
  'accepts a new declared artefact backdated before the lifecycle start': 'Native Git no-change handling and native file identity must ignore backdated mtime.',
  'refuses an untouched declared artefact present before the lifecycle': 'The native no-change transaction must reject baseline ignored artifact identity.',
  'refuses an untouched untracked non-ignored declared artefact present before the lifecycle': 'Native untracked selection must preserve the baseline artifact.',
  'refuses an untouched tracked declared artefact present before the lifecycle': 'Native tracked baseline identity must not count as a delivery.',
  'refuses an old file declared via a directory alias': 'Native directory alias identity is checked across a real report transaction.',
  'refuses an old file in an opaque ignored embedded repository': 'Native nested repository ignore opacity is the subject.',
  'refuses a pre-existing declared artefact rewritten during the run despite its old mtime': 'Native baseline identity must dominate mtime in the real report transaction.',
  'still refuses a real-git delivery that changes nothing and declares no artefact': 'An actual Git transaction must reject an unchanged delivery.',
  'keeps the lifecycle archive readable after removing its real git worktree': 'Native Git worktree removal must leave the outside archive readable.',
  'refuses to remove a marked worktree while its card is open, then removes it after the marker is cleared': 'The retention guard controls actual Git worktree deletion.',
  'refuses to remove a marked worktree when the board is unavailable and allows expiry in Done': 'A board response controls actual Git worktree deletion.',
  'fails closed for invalid, dangling, and foreign retention markers and names the marker and card': 'Native worktree identity and marker symlink handling guard real deletion.',
  'drives the real retention CLI through configured HTTP for terminal, open, and unavailable cards': 'The shipped CLI, native Git deletion and real HTTP transport are the subject.',
  'launches an independent lane from a read-only snapshot outside the worktree': 'A real detached worker races canonical brief edits against its immutable launch snapshot.',
  'does not terminate a launcher-reported process group after attesting its receipt': 'An actual POSIX process group must survive normal receipt completion.',
  'the shipped launcher keeps ordinary descendants in the terminated lane group [requires POSIX process groups and modes]': 'The shipped launcher must terminate actual descendants in its native process group.',
  'the shipped launcher keeps ordinary descendants in the terminated lane group [descendant PIDs are namespace-local inside a bwrap PID namespace]': 'The same native descendant contract retains its existing namespace capability condition.',
  'runs a lifecycle gate without the runner-only WT_* variables and keeps what a gate needs': 'The environment received by an actual gate subprocess is the subject.',
  'publishes only the genuine per-launch receipt while an old worker writes every other receipt': 'Two actual worker processes write competing receipts across the launcher process boundary.',
  'uses a file URL for the host-dir module in spawned lifecycle fixture launchers': 'This existing generated-launcher source contract is retained for the native launcher population.',
}

// A suite body runs once while its registrations are held, so that a suite with no case of the selected
// population is never registered. Outside a suite body, `held` is null and registration is immediate.
let held: { calls: Array<() => unknown>; cases: number } | null = null
function register<T>(call: () => T, isCase = false): T | undefined {
  if (!held) return call()
  held.calls.push(call)
  if (isCase) held.cases += 1
  return undefined
}
function holding(target: typeof vitestDescribe): typeof vitestDescribe {
  return new Proxy(target, {
    apply(suite, receiver, args: unknown[]) {
      const [title, body, ...rest] = args as [string, () => void, ...unknown[]]
      const parent = held
      const own: NonNullable<typeof held> = { calls: [], cases: 0 }
      held = own
      try { body() } finally { held = parent }
      if (own.cases === 0) return undefined
      return register(() => Reflect.apply(suite, receiver, [title, () => { for (const call of own.calls) call() }, ...rest]), true)
    },
    get(suite, key) {
      return key === 'sequential' ? holding(suite.sequential as typeof vitestDescribe) : Reflect.get(suite, key)
    },
  })
}
export const describe = holding(vitestDescribe)
export const beforeEach = (...args: Parameters<typeof vitestBeforeEach>) => { register(() => vitestBeforeEach(...args)) }
export const afterEach = (...args: Parameters<typeof vitestAfterEach>) => { register(() => vitestAfterEach(...args)) }

type Settle = <T>(body: () => T | Promise<T>) => Promise<T>
export function pilotSuiteTests(kind: 'runner' | 'lifecycle', integration: boolean, settle: Settle): typeof vitestIt {
  const reasons = kind === 'runner' ? runnerIntegrations : lifecycleIntegrations
  const wrap = (target: typeof vitestIt): typeof vitestIt => new Proxy(target, {
    apply(test, receiver, args: unknown[]) {
      const [title, body] = args as [string, (...args: unknown[]) => unknown]
      const native = Boolean(reasons[title]) || title.startsWith('the shipped launcher keeps ordinary descendants in the terminated lane group [')
      if (native !== integration) return undefined
      if (!integration) args[1] = (...values: unknown[]) => settle(() => body(...values))
      return register(() => Reflect.apply(test, receiver, args), true)
    },
    get(test, key) {
      if (key === 'each') return (...rows: unknown[]) => wrap(Reflect.apply(test.each, test, rows))
      if (key === 'skipIf' || key === 'runIf') return (condition: boolean) => wrap(test[key](condition) as typeof vitestIt)
      return Reflect.get(test, key)
    },
  })
  return wrap(vitestIt)
}
