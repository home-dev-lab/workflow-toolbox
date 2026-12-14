import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { expect } from 'vitest'
import type * as ts from 'typescript'

export const compilerDouble = {
  diagnostics: [] as ts.Diagnostic[],
  programs: [] as Array<{ roots: readonly string[]; options: ts.CompilerOptions }>,
  invocations: [] as Array<{ command: string; args: string[]; options: unknown; config: Record<string, unknown> }>,
  status: 0,
  expectedPrograms: 0,
  expectedInvocations: 0,
}

export function resetCompilerDouble(name: string) {
  compilerDouble.programs.length = 0
  compilerDouble.invocations.length = 0
  compilerDouble.status = 0
  compilerDouble.diagnostics = []
  compilerDouble.expectedPrograms = /^(?:fails the build on a type error|builds the clean fixture)/.test(name) ? 1 : 0
  compilerDouble.expectedInvocations = name.startsWith('typecheckViaCli:') ? 1 : 0
}

export function fakeProgram(roots: readonly string[], options: ts.CompilerOptions) {
  compilerDouble.programs.push({ roots, options })
  compilerDouble.diagnostics = basename(roots[0]!).startsWith('type-error.')
    ? [{ category: 1, code: 2322, messageText: 'fixture type error', file: undefined, start: undefined, length: undefined }]
    : []
  return {}
}

export function fakeTsc(command: string, args: string[], options: unknown) {
  const config = JSON.parse(readFileSync(args[2]!, 'utf8')) as Record<string, unknown>
  compilerDouble.invocations.push({ command, args, options, config })
  const entry = (config.files as string[])[0]!
  compilerDouble.status = basename(entry) === 'bad.ts' ? 2 : 0
  return { status: compilerDouble.status, stdout: '', stderr: '' }
}

export function assertCompilerBoundary() {
  expect(compilerDouble.programs).toHaveLength(compilerDouble.expectedPrograms)
  expect(compilerDouble.invocations).toHaveLength(compilerDouble.expectedInvocations)
  for (const { roots, options } of compilerDouble.programs) {
    expect(roots).toHaveLength(1)
    expect(options.noEmit).toBe(true)
  }
  for (const invocation of compilerDouble.invocations) {
    expect(invocation.command).toBe(process.execPath)
    expect(invocation.args[0]).toMatch(/(?:^|[/\\])tsc$/)
    expect(invocation.args[1]).toBe('--project')
    expect(invocation.options).toEqual({ stdio: 'inherit' })
    expect(invocation.config).toMatchObject({ compilerOptions: { noEmit: true }, include: [] })
    expect(invocation.config.files).toHaveLength(1)
    const entry = (invocation.config.files as string[])[0]!
    const nearest = join(dirname(entry), 'tsconfig.json')
    if (existsSync(nearest)) expect(invocation.config.extends).toBe(nearest)
    expect(existsSync(invocation.args[2]!)).toBe(false)
  }
}
