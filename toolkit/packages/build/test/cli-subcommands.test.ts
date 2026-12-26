// Tests for the off-repo `workflow-toolbox` subcommands: scaffold / debug / report and
// `build --typecheck`. debug/report are exercised through the literal
// journal-path mode (no ~/.claude dependency); scaffold through a spec fixture.
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { main, hasClassicCompilerApi, findNearestTsconfig, typecheckViaCli } from '../src/cli.js'
import { resetCompilerDouble, assertCompilerBoundary } from './helpers/compiler-double.js'
import { defineWorkflow } from '../src/define-workflow.js'
import { definePipeline } from '../src/define-pipeline.js'
import { moduleSandbox } from './helpers/module-sandbox.js'
const { tmpDirs, cleanup } = vi.hoisted(() => ({ tmpDirs: [] as string[], cleanup: [] as Array<() => void> }))

vi.mock('esbuild', () => ({ build: async (options: { entryPoints: string[]; globalName: string; write: boolean }) => {
  expect(options.write).toBe(false)
  expect(options.entryPoints).toHaveLength(1)
  expect(['__wt', '__wtp']).toContain(options.globalName)
  const fixture = moduleSandbox({ '../../src/define-workflow.js': { defineWorkflow },
    '../../src/define-pipeline.js': { definePipeline } }, {}).load(options.entryPoints[0]!).default as {
      spec?: object; meta?: object; run?: () => void
    }
  const value = fixture.spec ? `{spec:${JSON.stringify(fixture.spec)}}` : `{meta:${JSON.stringify(fixture.meta)},run:async()=>{}}`
  return { outputFiles: [{ text: `var ${options.globalName}={default:${value}};` }], warnings: [], errors: [] }
} }))

vi.mock('typescript', async (original) => {
  const { compilerDouble, fakeProgram } = await import('./helpers/compiler-double.js')
  const actual = await original<typeof import('typescript')>()
  const api = { ...actual, createProgram: fakeProgram, getPreEmitDiagnostics: () => compilerDouble.diagnostics,
  formatDiagnosticsWithColorAndContext: () => 'fixture type error' }
  return { ...api, default: api }
})
vi.mock('node:child_process', async () => {
  const { fakeTsc } = await import('./helpers/compiler-double.js')
  return { spawnSync: fakeTsc }
})
beforeEach(({ task }) => { resetCompilerDouble(task.name); vi.stubEnv('CLAUDE_CONFIG_DIR', makeTmpDir()) })
beforeEach(() => {
  vi.spyOn(process, 'cwd').mockReturnValue(makeTmpDir())
  vi.stubEnv('DWT_WORKFLOW_LOG_DIR', '')
})
vi.mock('node:path', async (original) => {
  const actual = await original<typeof path>()
  return { ...actual, resolve: (...parts: string[]) => actual.resolve(process.cwd(), ...parts),
    parse: (file: string) => ({ ...actual.parse(file), root: tmpDirs.includes(file) ? file : actual.parse(file).root }),
    dirname: (file: string) => tmpDirs.includes(file) ? file : actual.dirname(file) }
})
afterEach(assertCompilerBoundary)
afterEach(() => vi.unstubAllEnvs())

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FIXTURES = path.join(__dirname, 'fixtures')

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-sub-test-'))
  tmpDirs.push(dir)
  cleanup.push(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  })
  return dir
}

afterEach(() => {
  vi.restoreAllMocks()
  tmpDirs.length = 0
  for (const remove of cleanup.splice(0)) remove()
})

const SPEC = {
  meta: { name: 'sub-test-flow', description: 'Subcommand test workflow.' },
  steps: [{ pattern: 'fanOutAndSynthesize', phase: 'Work' }],
}

function writeSpec(dir: string): string {
  const p = path.join(dir, 'spec.json')
  fs.writeFileSync(p, JSON.stringify(SPEC), 'utf8')
  return p
}

/** A minimal journal parseJournal accepts (runId is the only hard requirement). */
const JOURNAL = JSON.stringify({
  runId: 'wf_subtest',
  status: 'completed',
  workflowProgress: [],
})

function writeJournalTree(dir: string): string {
  const wfDir = path.join(dir, 'proj', 'sess-9', 'workflows')
  fs.mkdirSync(wfDir, { recursive: true })
  const p = path.join(wfDir, 'wf_subtest.json')
  fs.writeFileSync(p, JOURNAL, 'utf8')
  return p
}

// ---------------------------------------------------------------------------
// workflow-toolbox scaffold
// ---------------------------------------------------------------------------

describe('cli main() — workflow-toolbox scaffold', () => {
  it('writes <name>.workflow.ts from a spec into --out-dir', async () => {
    const dir = makeTmpDir()
    const spec = writeSpec(dir)
    await main(['scaffold', spec, '--out-dir', dir])
    const out = path.join(dir, 'sub-test-flow.workflow.ts')
    expect(fs.existsSync(out)).toBe(true)
    const src = fs.readFileSync(out, 'utf8')
    expect(src).toContain('defineWorkflow')
    expect(src).toContain('fanOutAndSynthesize')
  })

  it('emits a minimal tsconfig.json when none exists (and not with --no-tsconfig)', async () => {
    const a = makeTmpDir()
    await main(['scaffold', writeSpec(a), '--out-dir', a])
    expect(fs.existsSync(path.join(a, 'tsconfig.json'))).toBe(true)
    const cfg = JSON.parse(fs.readFileSync(path.join(a, 'tsconfig.json'), 'utf8'))
    expect(cfg.compilerOptions.moduleResolution).toBe('bundler')

    const b = makeTmpDir()
    await main(['scaffold', writeSpec(b), '--out-dir', b, '--no-tsconfig'])
    expect(fs.existsSync(path.join(b, 'tsconfig.json'))).toBe(false)
  })

  it('never overwrites an existing tsconfig.json', async () => {
    const dir = makeTmpDir()
    fs.writeFileSync(path.join(dir, 'tsconfig.json'), '{"custom":true}', 'utf8')
    await main(['scaffold', writeSpec(dir), '--out-dir', dir])
    expect(fs.readFileSync(path.join(dir, 'tsconfig.json'), 'utf8')).toBe('{"custom":true}')
  })

  it('refuses to overwrite an existing skeleton without --force', async () => {
    const dir = makeTmpDir()
    const spec = writeSpec(dir)
    await main(['scaffold', spec, '--out-dir', dir])
    await expect(main(['scaffold', spec, '--out-dir', dir])).rejects.toThrow(/--force/)
    await main(['scaffold', spec, '--out-dir', dir, '--force'])
  })

  it('--stdout prints the source instead of writing files', async () => {
    const dir = makeTmpDir()
    const spec = writeSpec(dir)
    const writes: string[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      writes.push(String(chunk))
      return true
    })
    await main(['scaffold', spec, '--stdout'])
    expect(writes.join('')).toContain('defineWorkflow')
    expect(fs.existsSync(path.join(dir, 'sub-test-flow.workflow.ts'))).toBe(false)
  })

  it('throws an actionable error on a malformed spec', async () => {
    const dir = makeTmpDir()
    const bad = path.join(dir, 'bad.json')
    fs.writeFileSync(bad, JSON.stringify({ meta: { name: 'x' } }), 'utf8')
    await expect(main(['scaffold', bad])).rejects.toThrow(/description|steps/)
  })
})

// ---------------------------------------------------------------------------
// workflow-toolbox scaffold observer — through main(), the path npm consumers
// run (review lock, run wf_9f3dc111-f31: this branch previously had zero
// coverage at the published-CLI level; the pure emitter tests live in the
// scaffold package and never exercised this wiring).
// ---------------------------------------------------------------------------

const OBSERVER_SPEC = {
  name: 'sub-test-observer',
  description: 'Subcommand test observer.',
  watch: { roles: ['implementer'] },
  brain: { mandate: 'Watch the transcript delta and hint when external docs would help.' },
  emits: ['observer.hint'],
  actions: ['summary', 'wt-comm'],
}

function writeObserverSpec(dir: string): string {
  const p = path.join(dir, 'observer-spec.json')
  fs.writeFileSync(p, JSON.stringify(OBSERVER_SPEC), 'utf8')
  return p
}

describe('cli main() — workflow-toolbox scaffold observer', () => {
  it('writes <name>.observer.json into --out-dir, stamped and shaped', async () => {
    const dir = makeTmpDir()
    await main(['scaffold', 'observer', writeObserverSpec(dir), '--out-dir', dir])
    const out = path.join(dir, 'sub-test-observer.observer.json')
    expect(fs.existsSync(out)).toBe(true)
    const parsed = JSON.parse(fs.readFileSync(out, 'utf8')) as Record<string, unknown>
    expect(parsed['schemaVersion']).toBe(1)
    expect(parsed['name']).toBe('sub-test-observer')
  })

  it('refuses to overwrite without --force, allows with it', async () => {
    const dir = makeTmpDir()
    const spec = writeObserverSpec(dir)
    await main(['scaffold', 'observer', spec, '--out-dir', dir])
    await expect(main(['scaffold', 'observer', spec, '--out-dir', dir])).rejects.toThrow(/--force/)
    await main(['scaffold', 'observer', spec, '--out-dir', dir, '--force'])
  })

  it('--stdout prints the artifact instead of writing a file', async () => {
    const dir = makeTmpDir()
    const spec = writeObserverSpec(dir)
    const writes: string[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      writes.push(String(chunk))
      return true
    })
    await main(['scaffold', 'observer', spec, '--stdout'])
    expect(writes.join('')).toContain('"schemaVersion": 1')
    expect(fs.existsSync(path.join(dir, 'sub-test-observer.observer.json'))).toBe(false)
  })

  it('an invalid spec fails loud with the shared validator message', async () => {
    const dir = makeTmpDir()
    const bad = path.join(dir, 'bad-observer.json')
    fs.writeFileSync(bad, JSON.stringify({ ...OBSERVER_SPEC, actions: ['summary'] }), 'utf8')
    await expect(main(['scaffold', 'observer', bad])).rejects.toThrow(/actions lacks 'wt-comm'/)
  })
})

// ---------------------------------------------------------------------------
// workflow-toolbox scaffold capabilities — through main(), the path npm consumers
// run (review lock, run wf_5229b57d-4ca: the published-CLI wiring for this verb had
// zero coverage — the pure emitter tests live in the scaffold package and never
// exercised main()'s dispatch/help/next-hint here).
// ---------------------------------------------------------------------------

const CAPS_SPEC = {
  name: 'sub-test-caps',
  roles: { reviewer: { agent: 'wf-reviewer', needs: [{ need: 'code-intelligence' }] } },
  agents: { 'wf-reviewer': { description: 'Subcommand test reviewer.', prompt: 'Review.', tools: ['Read', '$cap:code-intelligence'] } },
}

function writeCapsSpec(dir: string): string {
  const p = path.join(dir, 'caps-spec.json')
  fs.writeFileSync(p, JSON.stringify(CAPS_SPEC), 'utf8')
  return p
}

describe('cli main() — workflow-toolbox scaffold capabilities', () => {
  it('writes <name>.capabilities.json into --out-dir, versioned and machine-agnostic', async () => {
    const dir = makeTmpDir()
    await main(['scaffold', 'capabilities', writeCapsSpec(dir), '--out-dir', dir])
    const out = path.join(dir, 'sub-test-caps.capabilities.json')
    expect(fs.existsSync(out)).toBe(true)
    const parsed = JSON.parse(fs.readFileSync(out, 'utf8')) as Record<string, unknown>
    expect(parsed['version']).toBe(1)
    expect(parsed['name']).toBeUndefined() // filename-only
    expect(JSON.stringify(parsed)).toContain('$cap:code-intelligence')
  })

  it('refuses to overwrite without --force, allows with it', async () => {
    const dir = makeTmpDir()
    const spec = writeCapsSpec(dir)
    await main(['scaffold', 'capabilities', spec, '--out-dir', dir])
    await expect(main(['scaffold', 'capabilities', spec, '--out-dir', dir])).rejects.toThrow(/--force/)
    await main(['scaffold', 'capabilities', spec, '--out-dir', dir, '--force'])
  })

  it('--stdout prints the artifact instead of writing a file', async () => {
    const dir = makeTmpDir()
    const spec = writeCapsSpec(dir)
    const writes: string[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      writes.push(String(chunk))
      return true
    })
    await main(['scaffold', 'capabilities', spec, '--stdout'])
    expect(writes.join('')).toContain('"version": 1')
    expect(fs.existsSync(path.join(dir, 'sub-test-caps.capabilities.json'))).toBe(false)
  })

  it('a machine-specific spec fails loud with the shared lint message (no file written)', async () => {
    const dir = makeTmpDir()
    const bad = path.join(dir, 'bad-caps.json')
    fs.writeFileSync(bad, JSON.stringify({
      ...CAPS_SPEC,
      agents: { 'wf-reviewer': { description: 'd', prompt: 'p', tools: ['mcp__serena__find_symbol'] } },
    }), 'utf8')
    await expect(main(['scaffold', 'capabilities', bad, '--out-dir', dir])).rejects.toThrow(/concrete MCP tool/)
    expect(fs.existsSync(path.join(dir, 'sub-test-caps.capabilities.json'))).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// workflow-toolbox scaffold agent — through main(), the path npm consumers run.
// The pure scaffoldAgent emitter is tested in the scaffold package; this locks
// the published-CLI wiring of the `agent` branch (sibling of the observer
// coverage above), card #1821306514896323997.
// ---------------------------------------------------------------------------

const AGENT_SPEC = {
  name: 'sub-test-agent',
  description: 'Subcommand test agent.',
  prompt: 'You review code and report findings.',
}

function writeAgentSpec(dir: string): string {
  const p = path.join(dir, 'agent-spec.json')
  fs.writeFileSync(p, JSON.stringify(AGENT_SPEC), 'utf8')
  return p
}

describe('cli main() — workflow-toolbox scaffold agent', () => {
  it('writes <name>.md into --out-dir, with the agent frontmatter', async () => {
    const dir = makeTmpDir()
    await main(['scaffold', 'agent', writeAgentSpec(dir), '--out-dir', dir])
    const out = path.join(dir, 'sub-test-agent.md')
    expect(fs.existsSync(out)).toBe(true)
    const md = fs.readFileSync(out, 'utf8')
    expect(md).toContain('\nname: sub-test-agent\n')
    expect(md).toContain('\ndescription: Subcommand test agent.\n')
  })

  it('refuses to overwrite without --force, allows with it', async () => {
    const dir = makeTmpDir()
    const spec = writeAgentSpec(dir)
    await main(['scaffold', 'agent', spec, '--out-dir', dir])
    await expect(main(['scaffold', 'agent', spec, '--out-dir', dir])).rejects.toThrow(/--force/)
    await main(['scaffold', 'agent', spec, '--out-dir', dir, '--force'])
  })

  it('--stdout prints the source instead of writing a file', async () => {
    const dir = makeTmpDir()
    const spec = writeAgentSpec(dir)
    const writes: string[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      writes.push(String(chunk))
      return true
    })
    await main(['scaffold', 'agent', spec, '--stdout'])
    expect(writes.join('')).toContain('\nname: sub-test-agent\n')
    expect(fs.existsSync(path.join(dir, 'sub-test-agent.md'))).toBe(false)
  })

  it('an invalid spec (missing prompt) fails loud with the shared validator message', async () => {
    const dir = makeTmpDir()
    const bad = path.join(dir, 'bad-agent.json')
    fs.writeFileSync(bad, JSON.stringify({ name: 'x', description: 'y' }), 'utf8')
    await expect(main(['scaffold', 'agent', bad])).rejects.toThrow(/prompt must be a string/)
  })
})

// ---------------------------------------------------------------------------
// workflow-toolbox debug / workflow-toolbox report — literal journal-path mode
// ---------------------------------------------------------------------------

describe('cli main() — workflow-toolbox debug / workflow-toolbox report', () => {
  it('debug accepts a literal journal path and emits JSON with --json', async () => {
    const dir = makeTmpDir()
    const journal = writeJournalTree(dir)
    const writes: string[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      writes.push(String(chunk))
      return true
    })
    await main(['debug', journal, '--json'])
    const parsed = JSON.parse(writes.join('')) as { journalPath: string }
    expect(parsed.journalPath).toBe(journal)
  })

  it('report renders the markdown report for a literal journal path', async () => {
    const dir = makeTmpDir()
    const journal = writeJournalTree(dir)
    const writes: string[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      writes.push(String(chunk))
      return true
    })
    await main(['report', journal])
    expect(writes.join('')).toContain('# Workflow Audit Report')
  })

  it('debug throws (with the scanned dir in the message) when nothing resolves', async () => {
    await expect(main(['debug', 'wf_does-not-exist-anywhere'])).rejects.toThrow(/no journal found/)
  })
})

// ---------------------------------------------------------------------------
// workflow-toolbox build --typecheck
// ---------------------------------------------------------------------------

describe('cli main() — workflow-toolbox build --typecheck', () => {
  it('fails the build on a type error in the entry', async () => {
    const outDir = makeTmpDir()
    const entry = path.join(FIXTURES, 'type-error.workflow.ts')
    await expect(
      main(['build', entry, '--out-dir', outDir, '--typecheck']),
    ).rejects.toThrow(/typecheck/)
    expect(fs.readdirSync(outDir)).toHaveLength(0)
  })

  it('builds the clean fixture with --typecheck enabled', async () => {
    const outDir = makeTmpDir()
    await main(['build', path.join(FIXTURES, 'hello.workflow.ts'), '--out-dir', outDir, '--typecheck'])
    expect(fs.existsSync(path.join(outDir, 'wt-fixture-hello.js'))).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// TS7 compatibility — card #1823971459928687753
// The native (Go) rewrite ships `require('typescript')` = version.cjs only
// (no `sys`/`createProgram`), so the old programmatic path crashed with
// "Cannot read properties of undefined (reading 'fileExists')". These lock the
// two halves of the fix: (1) capability detection routes 7+ away from the
// crashing in-process path; (2) the CLI subprocess path passes/fails correctly.
// TS7 isn't a devDependency, so the CLI path is exercised with the dev
// toolchain's own tsc — the tsc CLI contract is version-stable by design.
// ---------------------------------------------------------------------------

describe('cli — TS7 typecheck compatibility (#1823971459928687753)', () => {
  it('hasClassicCompilerApi: false for the TS7 native shape, true for the classic API', () => {
    // TS7 native: require('typescript') === version.cjs — { version } only.
    expect(hasClassicCompilerApi({ version: '7.0.2', versionMajorMinor: '7.0' } as never)).toBe(false)
    // The exact crash shape: createProgram present but sys undefined.
    expect(
      hasClassicCompilerApi({ createProgram: () => {}, getPreEmitDiagnostics: () => {}, sys: undefined }),
    ).toBe(false)
    // A partial API (createProgram + diagnostics + sys but missing findConfigFile)
    // must NOT be treated as classic — it would crash the in-process path.
    expect(
      hasClassicCompilerApi({
        createProgram: () => {},
        getPreEmitDiagnostics: () => {},
        sys: { fileExists: () => true },
      }),
    ).toBe(false)
    // Classic API (TS 5/6): all probed entry points present.
    expect(
      hasClassicCompilerApi({
        createProgram: () => {},
        getPreEmitDiagnostics: () => {},
        findConfigFile: () => undefined,
        sys: { fileExists: () => true },
      }),
    ).toBe(true)
  })

  it('findNearestTsconfig walks up to the nearest tsconfig.json, undefined when none', () => {
    const root = makeTmpDir()
    fs.writeFileSync(path.join(root, 'tsconfig.json'), '{}', 'utf8')
    const nested = path.join(root, 'a', 'b')
    fs.mkdirSync(nested, { recursive: true })
    expect(findNearestTsconfig(nested)).toBe(path.join(root, 'tsconfig.json'))
    // The walk terminates and returns undefined when no tsconfig.json exists up
    // to the filesystem root (there is none at `/`), never looping forever.
    expect(findNearestTsconfig(path.parse(process.cwd()).root)).toBeUndefined()
  })

})

function fixtureCompiler() {
  const root = makeTmpDir()
  const packageRoot = path.join(root, 'node_modules', 'typescript')
  fs.mkdirSync(packageRoot, { recursive: true })
  fs.writeFileSync(path.join(packageRoot, 'package.json'), '{"name":"typescript","bin":{"tsc":"bin/tsc"}}')
  return createRequire(path.join(root, 'package.json'))
}

describe('cli — consumer compiler dispatch', () => {

  it('typecheckViaCli: resolves a clean entry (extends the nearest tsconfig)', () => {
    const dir = makeTmpDir()
    fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true } }), 'utf8')
    const entry = path.join(dir, 'clean.ts')
    fs.writeFileSync(entry, 'const x: number = 42\nexport { x }\n', 'utf8')
    expect(() => typecheckViaCli(fixtureCompiler(), entry, '7.0.2')).not.toThrow()
  })

  it('typecheckViaCli: throws on a type error in the entry (fails the build)', () => {
    const dir = makeTmpDir()
    fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true } }), 'utf8')
    const entry = path.join(dir, 'bad.ts')
    fs.writeFileSync(entry, 'const x: number = "nope"\nexport { x }\n', 'utf8')
    expect(() => typecheckViaCli(fixtureCompiler(), entry, '7.0.2')).toThrow(/typecheck/)
  })

  it('typecheckViaCli: works with no nearby tsconfig (MINIMAL_TSCONFIG fallback)', () => {
    const dir = makeTmpDir()
    const bad = path.join(dir, 'bad.ts')
    fs.writeFileSync(bad, 'const x: number = "nope"\nexport { x }\n', 'utf8')
    // findNearestTsconfig may still find an ancestor tsconfig above os.tmpdir in
    // some environments; assert the error path regardless of which branch runs.
    expect(() => typecheckViaCli(fixtureCompiler(), bad, '7.0.2')).toThrow(/typecheck/)
  })
})

// ---------------------------------------------------------------------------
// workflow-toolbox pipeline (I5 authoring increment)
// ---------------------------------------------------------------------------

describe('cli main() — workflow-toolbox pipeline', () => {
  it('derives the output filename from the entry (.pipeline.ts stripped) into --out-dir', async () => {
    const outDir = makeTmpDir()
    await main(['pipeline', path.join(FIXTURES, 'hello.pipeline.ts'), '--out-dir', outDir])
    const outFile = path.join(outDir, 'hello.json')
    expect(fs.existsSync(outFile)).toBe(true)
    const spec = JSON.parse(fs.readFileSync(outFile, 'utf8')) as { goal: string; stages: unknown[] }
    expect(spec.goal).toBe('minimal fixture pipeline')
    expect(spec.stages).toHaveLength(2)
  })

  it('--out overrides the derived filename (without requiring .json)', async () => {
    const outDir = makeTmpDir()
    await main(['pipeline', path.join(FIXTURES, 'hello.pipeline.ts'), '--out-dir', outDir, '--out', 'custom-name'])
    expect(fs.existsSync(path.join(outDir, 'custom-name.json'))).toBe(true)
    expect(fs.existsSync(path.join(outDir, 'hello.json'))).toBe(false)
  })

  it('the written file ends with a trailing newline', async () => {
    const outDir = makeTmpDir()
    await main(['pipeline', path.join(FIXTURES, 'hello.pipeline.ts'), '--out-dir', outDir])
    const raw = fs.readFileSync(path.join(outDir, 'hello.json'), 'utf8')
    expect(raw.endsWith('\n')).toBe(true)
  })

  it('rejects a spec that fails the parsePipelineSpec round-trip, writing nothing', async () => {
    const outDir = makeTmpDir()
    await expect(
      main(['pipeline', path.join(FIXTURES, 'bad-roundtrip.pipeline.ts'), '--out-dir', outDir]),
    ).rejects.toThrow(/round-trip/)
    expect(fs.readdirSync(outDir)).toHaveLength(0)
  })

  it('fails the build on a type error in the entry with --typecheck', async () => {
    const outDir = makeTmpDir()
    await expect(
      main(['pipeline', path.join(FIXTURES, 'type-error.pipeline.ts'), '--out-dir', outDir, '--typecheck']),
    ).rejects.toThrow(/typecheck/)
    expect(fs.readdirSync(outDir)).toHaveLength(0)
  })

  describe('name injection (card #1813065099577918566 — pipelines become first-class citizens with a type)', () => {
    it("injects the entry-filename-derived name when the authored spec doesn't declare one", async () => {
      const outDir = makeTmpDir()
      await main(['pipeline', path.join(FIXTURES, 'hello.pipeline.ts'), '--out-dir', outDir])
      const spec = JSON.parse(fs.readFileSync(path.join(outDir, 'hello.json'), 'utf8')) as { name?: string }
      expect(spec.name).toBe('hello')
    })

    it("preserves the author's own declared name, never overwriting it with the filename-derived one", async () => {
      const outDir = makeTmpDir()
      await main(['pipeline', path.join(FIXTURES, 'hello-named.pipeline.ts'), '--out-dir', outDir])
      const spec = JSON.parse(fs.readFileSync(path.join(outDir, 'hello-named.json'), 'utf8')) as { name?: string }
      expect(spec.name).toBe('custom-pattern-name')
    })

    it('the injected name follows the ENTRY filename, not --out (which only overrides the output FILENAME)', async () => {
      const outDir = makeTmpDir()
      await main(['pipeline', path.join(FIXTURES, 'hello.pipeline.ts'), '--out-dir', outDir, '--out', 'custom-name'])
      const spec = JSON.parse(fs.readFileSync(path.join(outDir, 'custom-name.json'), 'utf8')) as { name?: string }
      expect(spec.name).toBe('hello')
    })

    it("regression: name injection preserves the AUTHOR's own key order within a stage — must never reorder via the round-tripped result.spec (parseStageSpecV2 reconstructs a fixed {name,workflow,[input],[gateAfter],[artifact]} order, which once silently reordered every artifact)", async () => {
      const outDir = makeTmpDir()
      await main(['pipeline', path.join(FIXTURES, 'hello-key-order.pipeline.ts'), '--out-dir', outDir])
      const raw = fs.readFileSync(path.join(outDir, 'hello-key-order.json'), 'utf8')
      const planStage = (JSON.parse(raw) as { stages: Record<string, unknown>[] }).stages[0]!
      // Object.keys preserves the STRING text's own key order (JSON.parse inserts keys in
      // source order) — this is the exact author order the fixture declares: name, workflow,
      // gateAfter, artifact, input. The buggy path put `input` third (right after `workflow`).
      expect(Object.keys(planStage)).toEqual(['name', 'workflow', 'gateAfter', 'artifact', 'input'])
      expect(raw).toContain('"name": "hello-key-order"') // the injection itself still landed
    })
  })
})
