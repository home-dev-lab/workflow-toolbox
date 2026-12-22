# Test-conversion inventory

From `toolkit/`:

```sh
pnpm test-conversion ..
pnpm vitest run scripts/test/test-conversion.test.ts
pnpm vitest run scripts/test/test-conversion-provenance.test.ts
pnpm vitest run scripts/test/test-conversion-temp-flow.test.ts
pnpm vitest run scripts/test/test-conversion-vitest.test.ts
```

The runner accepts the repository root, prints every test's verdict and dependency
families, followed by evidence lines and JSON totals. A successful scan exits zero
even when files need conversion. It reads `toolkit/`, `plugin/` and `plugins/`,
including `.test.ts`, `.test.mjs`, `.test.js` and explicit `.e2e.*` files, excluding
dependency, Git, scratch, coverage and generated distribution directories.

`classifySource(source, file, override, options)` returns
`{file, kind, families, evidence, verdict, why}`. `inventoryFor(root, overrides)`
adds relative test-helper-return analysis (up to three import edges), including
TypeScript helpers imported using their emitted `.js` spelling. Application and
host-adapter graphs are not recursively summarized; unknown returns stay flagged.
`runInventory(root, output, overrideFile)` optionally publishes JSON and a convert
list with same-directory atomic replacement. Overrides are explicit input; the
printing runner does not load hidden overrides or create output directories.

## Analysis policy

This ports the supplied lexical/provenance detector. Comments, strings, regexes,
imports and module-double factories are not executable dependency evidence.
TypeScript's installed parser blanks type-only syntax, annotations, generics,
casts and `satisfies` without shifting source coordinates. Exported bodies and
enum initializers remain executable. Helpers are parsed, never executed.

Repository and temporary path provenance propagates through constants, aliases,
returned objects, destructuring, callbacks and scanners. Simple variable and dotted
property assignments accumulate origins, including assignments in hooks. Local
helpers that invoke callback parameters and named-list `forEach` callbacks pass
their argument origins onward. Empty-string, null and undefined placeholders do
not add a path origin; a non-temp assignment keeps a write flagged even when the
same target also receives a temporary path. Committed reads and
temporary fixture IO are deterministic. Unknown reads and repository writes stay
flagged. Environment-selected committed alternatives are safe; an arbitrary
environment path with a committed fallback remains unknown.

Controlled bindings use the actual owned `unit-host.mjs`, `hook-unit-host.mjs`,
`unit-memory-files.mjs`, `unit-host-clock.mjs`, `memory-files.{ts,mjs}`,
`memory-index.ts`, `module-sandbox.ts`, `grounding-unit-fixture.ts`,
`probe-unit-fixture.mjs`, `owned-lane-unit-fixture.ts` and runtime `fake.ts`
modules. Comma aliases, fixture process/env, recorder spawn aliases and local
policy `connect` calls preserve their binding identity. A native call beside a
fixture remains evidence. `fixture-filesystem.ts`, host adapters and private
disk-backed hosts are deliberately not blanket-controlled.

Vitest setup hooks propagate fake timers to their descendant tests, including
table-driven and concurrent forms. Cleanup hooks do not invalidate earlier fake
clock calls. Restoring real timers inside a test exposes subsequent native calls;
sibling suites and tests do not acquire one another's timers. `vi.mock`, replaced
`vi.spyOn(Date, 'now')` and `vi.stubEnv` establish controlled inputs within their
recognized scope. Spying without a replacement remains native. Setting system
time alone does not replace timers.

## Boundaries

This is static triage, not a proof of runtime isolation. Dynamic imports,
complex reassignment, arbitrary inter-file execution and complex escaped callbacks need
review. Owned fixture conventions assume those modules keep sealing their
exports; a fixture name is not a general exemption for disk-backed helpers.
Dynamic timer option subsets, conditional hook execution, aliased Vitest APIs, async
interleavings and restore/reset variants beyond the documented forms are not
fully modeled. Path origin does not prove Git tracking, symlink containment or
the behavior of unknown wrappers. Integration filenames retain
`keep-integration` even when they carry dependency evidence. Family counts are
per-file and overlap, so they do not sum to the verdict total.

The inert `.txt` witnesses preserve the supplied source shapes. Upstream tests
that read files from a different repository were ported to inline witnesses, so
all tests run in an ordinary checkout using temporary scratch directories.
