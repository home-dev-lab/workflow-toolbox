import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as url from 'node:url'
import * as crypto from 'node:crypto'
import * as util from 'node:util'
import { inProcessCli } from './in-process-cli.mjs'

export const fixtureInstant = 1785672000000
export class FixtureDate extends Date {
  constructor(value: string | number = fixtureInstant) { super(value) }
  static now() { return fixtureInstant }
  getFullYear() { return this.getUTCFullYear() }
  getMonth() { return this.getUTCMonth() }
  getDate() { return this.getUTCDate() }
}

/** Run the unchanged module graph with real private-directory fs and explicit host doubles. */
export function privatePluginCli(file: string, options: {
  input?: string | undefined; args?: string[]; env?: NodeJS.ProcessEnv; cwd: string; files?: typeof fs
}) {
  const env = { HOME: path.join(options.cwd, 'home'), CLAUDE_CONFIG_DIR: path.join(options.cwd, 'config'),
    WT_GUARD_JOURNAL_DIR: path.join(options.cwd, 'journal'), WT_GUARD_JOURNAL_TEST_ORIGIN: '1', ...options.env }
  const cache = new Map<string, ReturnType<typeof inProcessCli>>()
  const load = (filename: string, args: string[] = []) => {
    const modules = imports(filename)
    return inProcessCli(url.pathToFileURL(filename), { args, env, modules, cwd: options.cwd,
      globals: { Date: FixtureDate, URL, console: {
        log: (text: unknown) => { output.stdout += `${text}\n` },
        error: (text: unknown) => { output.stderr += `${text}\n` },
      } } })
  }
  const output = { stdout: '', stderr: '' }
  const imports = (filename: string): Record<string, unknown> => new Proxy({}, {
    getOwnPropertyDescriptor: () => ({ configurable: true, enumerable: true }),
    get: (_target, name: string) => dependency(name, filename),
  })
  const dependency = (name: string, filename: string): unknown => {
    if (name.startsWith('.')) {
      const child = path.resolve(path.dirname(filename), name)
      if (!cache.has(child)) cache.set(child, load(child))
      return cache.get(child)!.exports
    }
    return hostModules(options, env, output)[name] ?? (() => { throw new Error(`unprovided import: ${name}`) })()
  }
  const result = load(file, options.args)
  return { ...result, stdout: result.stdout + output.stdout, stderr: result.stderr + output.stderr }
}

function hostModules(options: { cwd: string; input?: string | undefined; files?: typeof fs }, env: NodeJS.ProcessEnv, output: { stdout: string; stderr: string }) {
  const files = options.files ?? fs
  const filesystem = { ...files, readFileSync: (file: fs.PathOrFileDescriptor, ...args: unknown[]) =>
    file === 0 ? options.input ?? '' : Reflect.apply(files.readFileSync, files, [file, ...args]),
  writeSync: (fd: number, text: string) => {
    if (fd !== 1 && fd !== 2) return files.writeSync(fd, text)
    output[fd === 1 ? 'stdout' : 'stderr'] += text
    return Buffer.byteLength(text)
  } }
  const operatingSystem = { ...os, homedir: () => path.join(options.cwd, 'home'), tmpdir: () => options.cwd }
  const paths = { ...path, resolve: (...args: string[]) => path.resolve(options.cwd, ...args) }
  return {
    'node:fs': { ...filesystem, default: filesystem },
    'node:os': { ...operatingSystem, default: operatingSystem },
    'node:path': { ...paths, default: paths },
    'node:url': url, 'node:crypto': crypto, 'node:util': util,
    'node:child_process': { spawnSync: childAdapter(options.cwd, env) },
  } as Record<string, unknown>
}

function childAdapter(cwd: string, env: NodeJS.ProcessEnv) {
  return (command: string, args: string[], settings: { encoding: string; timeout: number }) => {
    if (command !== '/fixture/node' || settings.encoding !== 'utf8' || settings.timeout !== 5000)
      throw new Error(`unexpected child: ${JSON.stringify({ command, args, settings })}`)
    return privatePluginCli(args[0]!, { cwd, env, args: args.slice(1) })
  }
}
