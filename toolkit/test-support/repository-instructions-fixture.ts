import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import { expect } from 'vitest'

type Entry = { mode: string; text: string }
type Tree = Map<string, Entry>
type Repository = { root: string; head: string; trees: Map<string, Tree>; index: Tree }
const repositories = new Map<string, Repository>()
const digest = (text: string) => createHash('sha1').update(text).digest('hex')

export function registerRepository(root: string): void {
  repositories.set(root, { root, head: '', trees: new Map(), index: new Map() })
}

function repository(root: string): Repository {
  const found = [...repositories.values()].find((item) => root === item.root || root.startsWith(`${item.root}${sep}`))
  if (!found) throw new Error('not a repository')
  return found
}

function workingTree(root: string, prefix = ''): Tree {
  const tree: Tree = new Map()
  for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
    const name = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) for (const [key, value] of workingTree(root, name)) tree.set(key, value)
    else tree.set(name, { mode: '100644', text: readFileSync(join(root, name), 'utf8') })
  }
  return tree
}

export function fixtureGit(root: string, ...args: string[]): { stdout: string; status: number } {
  const repo = repository(root)
  const [command, ...rest] = args
  if (command === 'init' || command === 'config') return { stdout: '', status: 0 }
  if (command === 'add') repo.index = new Map([...repo.index, ...workingTree(root)])
  else if (command === 'update-index') {
    const [mode, object, name] = rest.at(-1)!.split(',') as [string, string, string]
    repo.index.set(name, { mode, text: object })
  } else if (command === 'commit') {
    repo.index = new Map([...repo.index, ...workingTree(root)])
    repo.head = digest(JSON.stringify([...repo.index]))
    repo.trees.set(repo.head, new Map(repo.index))
  } else if (command === 'rev-parse') return { stdout: repo.head, status: 0 }
  else throw new Error(`unexpected fixture Git command: ${args.join(' ')}`)
  return { stdout: '', status: 0 }
}

export function stageLink(root: string, name: string, text: string): void {
  repository(root).index.set(name, { mode: '120000', text })
}

function selectedTree(repo: Repository, revision: string): Tree {
  const tree = repo.trees.get(revision === 'HEAD' ? repo.head : revision)
  if (!tree) throw new Error('unknown commit')
  return tree
}

export function readFixtureGit(root: string, args: string[], options: { maxBuffer: number; timeout: number }): Buffer {
  expect(options).toEqual({ maxBuffer: expect.any(Number), timeout: 10_000 })
  const repo = repository(root)
  const [command, ...rest] = args
  if (command === 'rev-parse') {
    if (rest[0] === '--show-toplevel') {
      expect(args).toEqual(['rev-parse', '--show-toplevel'])
      expect(options.maxBuffer).toBe(64 * 1024)
      return Buffer.from(repo.root)
    }
    expect(args.slice(0, 3)).toEqual(['rev-parse', '--verify', '--end-of-options'])
    expect(options.maxBuffer).toBe(4096)
    const ref = rest[2]!.replace(/\^\{commit\}$/, '')
    selectedTree(repo, ref)
    return Buffer.from(ref === 'HEAD' ? repo.head : ref)
  }
  if (command === 'ls-tree') {
    expect(args.slice(0, 4)).toEqual(['ls-tree', '-r', '-z', '--full-tree'])
    expect(options.maxBuffer).toBe(64 * 1024 * 1024)
    return Buffer.from([...selectedTree(repo, rest[3]!)].map(([name, entry]) =>
      `${entry.mode} ${entry.mode === '160000' ? 'commit' : 'blob'} ${digest(entry.text)}\t${name}\0`).join(''))
  }
  expect(command).toBe('cat-file')
  expect(rest[0]).toBe('blob')
  expect(args).toHaveLength(3)
  expect(options.maxBuffer).toBe(4 * 1024 * 1024)
  const entry = [...repo.trees.values()].flatMap((tree) => [...tree.values()]).find((item) => digest(item.text) === rest[1])
  if (!entry) throw new Error('unknown blob')
  return Buffer.from(entry.text)
}
