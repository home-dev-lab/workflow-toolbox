import { expect } from 'vitest'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path, { dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'
import { moduleSandbox } from './module-sandbox.js'
import { hookSandbox } from './hook-sandbox.js'
import { inProcessCli } from './in-process-cli.mjs'

export async function standaloneLocks(script: string, count: number) {
  const pending: Array<() => unknown> = []
  const names: string[] = []
  const test = (name: string, run: () => unknown) => {
    names.push(name)
    pending.push(run)
  }
  // Keep the sandbox's import graph and private process, but evaluate every body in
  // the assert module's realm. Native prototypes and reference identity then agree
  // without cloning values or weakening any of node:assert/strict's methods.
  moduleSandbox({ 'node:test': { test }, 'node:assert/strict': assert }, {
    setImmediate, process: { env: {}, argv: ['node', '/fixture/not-an-entry.mjs'] },
    __standaloneEvaluate: evaluateStandalone,
  }, standaloneSource).load(script)
  for (const run of pending) await run()
  expect(names).toHaveLength(count)
}

function standaloneSource(file: string) {
  const meta = JSON.stringify({ url: pathToFileURL(file).href, filename: file, dirname: dirname(file) })
  const code = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    transformers: { before: [(context) => {
      const visit: ts.Visitor = (node) => ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword
        ? context.factory.createIdentifier(`(${meta})`) : ts.visitEachChild(node, visit, context)
      return (source) => ts.visitNode(source, visit) as ts.SourceFile
    }] },
  }).outputText.replace(/^#![^\n]*\n/, '')
  return `__standaloneEvaluate(${JSON.stringify(code)}, require, module, exports, process, setImmediate, __filename, __dirname)`
}

function evaluateStandalone(code: string, ...bindings: unknown[]) {
  return new Function('require', 'module', 'exports', 'process', 'setImmediate', '__filename', '__dirname', code)(...bindings)
}

export function serializedHook(script: string, input?: unknown) {
  const host = hookSandbox()
  const spawnSync = (command: string, args: string[], options: { encoding: string; timeout: number; cwd: string }) => {
    expect(command).toBe('/runtime/node')
    expect(isAdoptInstaller(args[0]!), args[0]).toBe(true)
    expect(args.slice(1)).toEqual(['--check', '--set', expect.stringMatching(/^(rules|agents|scripts)$/), '--dir', expect.any(String)])
    expect(options).toMatchObject({ encoding: 'utf8', timeout: 5_000 })
    return { status: 0, stdout: '  fixture.md: ABSENT\n', stderr: '' }
  }
  const loaded = host.run('lib/guard-journal.mjs', input, { WT_GUARD_MODE: 'enforce', WT_ADOPT_REFRESH: 'notice-only' }, [], {
    'node:child_process': { spawnSync },
  })
  const modules: Record<string, unknown> = {}
  const imports = [...script.matchAll(/from\s+("[^"]+")/g)]
  for (const match of imports) {
    const url = JSON.parse(match[1]!) as string
    modules[url] = loaded.load(new URL(url))
  }
  const result = inProcessCli(proofUrl(), { source: script, modules })
  expect(result.status, result.stderr).toBe(0)
  return JSON.parse(loaded.stdout || result.stdout)
}

interface ProofPaths { path: { resolve: (...parts: string[]) => string }, pathToFileURL: (file: string) => URL }

/** The proof module's URL: an absolute file of the host, so `fileURLToPath` accepts it on every OS (a drive on Windows). */
export function proofUrl(host: ProofPaths = { path, pathToFileURL }) {
  return host.pathToFileURL(host.path.resolve('/fixture/proof.mjs'))
}

/** The adopt installer's path, in either separator: the hook spawns it by the checkout path in the host's own spelling. */
export function isAdoptInstaller(file: string) {
  return /[\\/]skills[\\/]adopt[\\/]scripts[\\/]install\.mjs$/.test(file)
}

/** A skill manifest path, in either separator: the role reads them from the checkout with the host's own spelling. */
export function isSkillManifest(file: string) {
  return /[\\/]SKILL\.md$/.test(file)
}

export function eventRole() {
  const host = hookSandbox()
  const fs = { ...host.fs, cpSync: () => {}, readFileSync: (file: string, encoding?: unknown) =>
    isSkillManifest(file) ? '---\nname: fixture\n---\n' : host.fs.readFileSync(file, encoding) }
  const loaded = host.run('lib/sdk-role-profile.mjs', {}, {}, [], { 'node:fs': fs })
  const prepare = loaded.load(new URL('../../../../../plugin/bin/lib/sdk-role-profile.mjs', import.meta.url)).prepareSdkRole as
    (role: string, options: Record<string, unknown>) => { hooks: { PreToolUse: Array<{ hooks: Array<(input: unknown) => Promise<unknown>> }> } }
  return prepare('tdd', { worktree: '/fixture', exists: () => true, env: { WT_CONTEXT_PLUGIN_ROOT: '/fixture/context-mode' },
    adapterOptions: { runScript: async () => ({ code: 1, stdout: '', stderr: 'fixture failure' }), log: () => {} } })
}
