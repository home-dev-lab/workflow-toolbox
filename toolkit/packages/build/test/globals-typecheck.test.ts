// globals-typecheck.test.ts — validates packages/runtime/globals.d.ts compiles
// cleanly and that the glue snippet's free variables all resolve to declared
// ambient globals.
//
// This is the FIRST place globals.d.ts has ever been compiled — previously it
// was never included in any tsconfig. The TypeScript compiler API is used here
// so we can assert on diagnostics without actually emitting files.

import { describe, it, expect } from 'vitest'
import * as ts from 'typescript'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { SANDBOX_GLOBAL_NAMES } from '../src/bundle.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// Path to the real globals.d.ts (outside src/, at package root).
// From packages/build/test/ -> ../../runtime/globals.d.ts (sibling package).
const GLOBALS_DTS = path.resolve(__dirname, '../../runtime/globals.d.ts')

// CompilerOptions that match how the glue snippet will be consumed:
// strict, noEmit, ES2022, ESNext modules, bundler resolution.
const COMPILER_OPTIONS: ts.CompilerOptions = {
  types: [],
  lib: ['lib.es2022.d.ts'],
  strict: true,
  noEmit: true,
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
}

const snippets = new Map<string, string>()
// These are real compiler integration checks. Exclude ambient installed @types;
// they are not part of the sandbox contract and can dwarf the declaration graph.
const COMPILER_INTEGRATION_MS = 120_000

function writeTmp(content: string, suffix = '.ts'): string {
  const file = path.resolve('/virtual', `snippet-${snippets.size}${suffix}`)
  snippets.set(file, content)
  return file
}

function compilerHost(): ts.CompilerHost {
  const host = ts.createCompilerHost(COMPILER_OPTIONS)
  const read = host.readFile
  const exists = host.fileExists
  host.readFile = (file) => snippets.get(path.resolve(file)) ?? read(file)
  host.fileExists = (file) => snippets.has(path.resolve(file)) || exists(file)
  host.getSourceFile = (file, version) => {
    const text = host.readFile(file)
    return text === undefined ? undefined : ts.createSourceFile(file, text, version)
  }
  return host
}

// TypeScript's internal SourceFile#fileName is always forward-slash-normalized
// (even on win32), while `snippetFile` comes from Node's path.join and uses
// the native separator — compare after normalizing both, or the filter drops
// every diagnostic on Windows and this check silently becomes a no-op there.
function toPosix(p: string): string {
  return p.split(path.sep).join('/')
}

function getDiagnostics(snippetFile: string): ts.Diagnostic[] {
  const program = ts.createProgram([snippetFile, GLOBALS_DTS], COMPILER_OPTIONS, compilerHost())
  const target = toPosix(snippetFile)
  return ts.getPreEmitDiagnostics(program).filter(d => d.file !== undefined && toPosix(d.file.fileName) === target) as ts.Diagnostic[]
}

// ---------------------------------------------------------------------------
// POSITIVE case: glue snippet using SANDBOX_GLOBAL_NAMES names resolves cleanly
// ---------------------------------------------------------------------------

describe('globals-typecheck — positive: glue snippet typechecks', () => {
  it('zero diagnostics for a snippet using all SANDBOX_GLOBAL_NAMES globals', () => {
    // Generate a snippet referencing every SANDBOX_GLOBAL_NAMES name — these are declared
    // in globals.d.ts; the snippet must typecheck with zero errors.
    const snippet = [
      `const __rt = { ${SANDBOX_GLOBAL_NAMES.join(', ')} };`,
      `const __a: unknown = typeof args !== 'undefined' ? args : undefined;`,
      `export {}`,
    ].join('\n')

    const snippetFile = writeTmp(snippet)
    const diagnostics = getDiagnostics(snippetFile)

    expect(diagnostics).toHaveLength(0)
  }, COMPILER_INTEGRATION_MS)

  it('globals.d.ts itself compiles without errors', () => {
    // A minimal snippet that just imports — verifies the .d.ts is self-consistent
    const snippet = `export {}`
    const snippetFile = writeTmp(snippet)
    const program = ts.createProgram([snippetFile, GLOBALS_DTS], COMPILER_OPTIONS, compilerHost())
    const allDiag = ts.getPreEmitDiagnostics(program)
    // Filter to diagnostics originating in globals.d.ts
    const globalsErrors = Array.from(allDiag).filter(
      d => d.file?.fileName === GLOBALS_DTS,
    )
    expect(globalsErrors).toHaveLength(0)
  }, COMPILER_INTEGRATION_MS)
})

// ---------------------------------------------------------------------------
// NEGATIVE case: the check must have teeth
// ---------------------------------------------------------------------------

describe('globals-typecheck — negative: bogus global produces diagnostic', () => {
  it('diagnostics.length > 0 for a snippet referencing zzyzx (non-existent global)', () => {
    const snippet = [
      `const __bad = zzyzx;`,
      `export {}`,
    ].join('\n')

    const snippetFile = writeTmp(snippet)
    const diagnostics = getDiagnostics(snippetFile)

    expect(diagnostics.length).toBeGreaterThan(0)
  }, COMPILER_INTEGRATION_MS)

  it('diagnostic message mentions zzyzx', () => {
    const snippet = [
      `const __bad = zzyzx;`,
      `export {}`,
    ].join('\n')

    const snippetFile = writeTmp(snippet)
    const diagnostics = getDiagnostics(snippetFile)

    const messages = diagnostics.map(d =>
      ts.flattenDiagnosticMessageText(d.messageText, '\n'),
    )
    expect(messages.some(m => m.includes('zzyzx'))).toBe(true)
  }, COMPILER_INTEGRATION_MS)
})
