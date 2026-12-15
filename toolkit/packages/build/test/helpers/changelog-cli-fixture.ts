import { posix } from 'node:path'
import { expect } from 'vitest'
import { inProcessCli } from './in-process-cli.mjs'
import { fakeGit } from './fake-git.js'

const entry = new URL('../../../../../plugin/bin/wt-changelog-entry.mjs', import.meta.url)
const help = new URL('../../../../../plugin/bin/lib/cli-help.mjs', import.meta.url)
const initial = '# Changelog\n\n## [Unreleased]\n\n### Added\n\n### Changed\n\n### Fixed\n'

export function changelogFixture() {
  const files = new Map([
    ['plugin/CHANGELOG.md', initial],
    ['toolkit/packages/public/package.json', '{"name":"@wt/public","publishConfig":{"access":"public"}}\n'],
    ['toolkit/packages/private/package.json', '{"name":"@wt/private","private":true,"publishConfig":{"access":"restricted"}}\n'],
  ])
  const directories = new Set(['plugin', 'toolkit/.changeset'])
  const calls: unknown[] = []
  const git = fakeGit({
    '["rev-parse","--abbrev-ref","HEAD"]': { status: 0, stdout: 'card/changelog\n' },
    '["diff","--name-only","HEAD"]': { status: 0, stdout: '' },
  })
  const fs = memoryFiles(files, directories, calls)
  const run = (...args: string[]) => {
    const modules: Record<string, unknown> = {
      'node:fs': fs, 'node:path': { join: posix.join },
      'node:child_process': { execFileSync: (command: string, argv: string[], options: Record<string, unknown>) => {
        expect(options).toEqual({ encoding: 'utf8' })
        return git.run(command, argv, options).stdout
      } },
    }
    modules['./lib/cli-help.mjs'] = inProcessCli(help, { modules: {} }).exports
    return inProcessCli(entry, { args, modules })
  }
  return { files, calls, git, run }
}

function memoryFiles(files: Map<string, string>, directories: Set<string>, calls: unknown[]) {
  return {
    existsSync: (file: string) => files.has(file) || directories.has(file),
    readFileSync: (file: string, encoding: string) => {
      expect(encoding).toBe('utf8')
      if (!files.has(file)) throw new Error(`missing fixture file: ${file}`)
      return files.get(file)!
    },
    mkdirSync: (file: string, options: unknown) => {
      expect(options).toEqual({ recursive: true })
      calls.push(['mkdir', file, options]); directories.add(file)
    },
    writeFileSync: (file: string, body: string) => {
      if (!directories.has(posix.dirname(file))) throw new Error(`missing fixture parent: ${file}`)
      calls.push(['write', file, body]); files.set(file, body)
    },
  }
}
