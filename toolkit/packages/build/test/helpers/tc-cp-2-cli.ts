import { readFileSync as readSource } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as url from 'node:url'
import * as crypto from 'node:crypto'
import * as util from 'node:util'
import * as memory from '../../../../test-support/memory-hook-files.js'
import { inProcessCli } from './in-process-cli.mjs'

export const roots: string[] = []
export const tmpdir = () => '/fixture'
export const { mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync } = memory
export function readFileSync(file: string, encoding: 'utf8'): string {
  return file.includes('/plugin/') && !memory.existsSync(file) ? readSource(file, encoding) : memory.readFileSync(file, encoding)
}
memory.prepareFiles()

function directory(file: string) {
  const names = memory.readdirSync(file)
  return { readSync: () => names.length ? { name: names.shift()! } : null, closeSync: () => {} }
}

/** Execute the complete unchanged hook graph against fixture-owned files and process state. */
export function privatePluginCli(file: string, options: { input: string; cwd: string; env?: NodeJS.ProcessEnv }) {
  const env = { HOME: path.join(options.cwd, 'home'), CLAUDE_CONFIG_DIR: path.join(options.cwd, 'config'),
    WT_GUARD_JOURNAL_DIR: path.join(options.cwd, 'journal'), WT_GUARD_JOURNAL_TEST_ORIGIN: '1', ...options.env }
  const output = { stdout: '', stderr: '' }
  const filesystem = { ...memory.memoryFiles, constants: { O_RDONLY: 0, O_NONBLOCK: 2048 }, opendirSync: directory,
    readFileSync: (file: string | number, encoding: 'utf8') => file === 0 ? options.input : memory.readFileSync(file, encoding),
    writeSync: (fd: number, text: string) => {
      if (fd !== 1 && fd !== 2) return memory.writeSync(fd, text)
      output[fd === 1 ? 'stdout' : 'stderr'] += text
      return Buffer.byteLength(text)
    } }
  const host = { 'node:fs': { ...filesystem, default: filesystem }, 'node:path': { ...path, default: path },
    'node:os': { ...os, default: { ...os, homedir: () => env.HOME, tmpdir } }, 'node:url': url,
    'node:crypto': crypto, 'node:util': util }
  const cache = new Map<string, ReturnType<typeof inProcessCli>>()
  const load = (filename: string): ReturnType<typeof inProcessCli> => {
    const modules = new Proxy({}, { getOwnPropertyDescriptor: () => ({ configurable: true, enumerable: true }),
      get: (_target, name: string): unknown => {
        if (!name.startsWith('.')) return host[name as keyof typeof host]
        const child = path.resolve(path.dirname(filename), name)
        if (!cache.has(child)) cache.set(child, load(child))
        return cache.get(child)!.exports
      } })
    return inProcessCli(url.pathToFileURL(filename), { modules, env, cwd: options.cwd,
      globals: { Date: FixtureDate, URL } })
  }
  const result = load(file)
  return { ...result, stdout: result.stdout + output.stdout, stderr: result.stderr + output.stderr }
}

class FixtureDate extends Date {
  constructor(value: string | number = 1785672000000) { super(value) }
  static now() { return 1785672000000 }
}
