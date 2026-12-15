import { createHash } from 'node:crypto'
import { expect } from 'vitest'
import { fixtureKey } from './fixture-path.js'

type Tree = Map<string, { text: string; mode: number }>
type Repository = { head: string; count: number; tree: Tree; index: Tree }
export class LifecycleGit {
  repositories = new Map<string, Repository>()
  trees = new Map<string, Tree>()
  constructor(private memory: { readonly entries: Map<string, { content: Buffer; directory: boolean; mode: number }> }, private env: Record<string, string>) {}
  tree(root: string, names?: string[]) {
    root = fixtureKey(root)
    return new Map([...this.memory.entries].filter(([file, entry]) => file.startsWith(`${root}/`) && !entry.directory)
      .map(([file, entry]) => [file.slice(root.length + 1), { text: entry.content.toString(), mode: entry.mode }] as const)
      .filter(([name]) => names ? names.includes(name) : !name.startsWith('.lane/') && !name.startsWith('.claude/') && !name.startsWith('.git/')))
  }
  run = (program: string, argv: string[], options: { cwd?: string; env?: Record<string, string>; input?: string; maxBuffer?: number } = {}): string => {
    expect(program).toBe('git')
    const root = fixtureKey(options.cwd!)
    let args = argv
    while (args[0] === '-c') args = args.slice(2)
    if (args[0] === 'init') { this.repositories.set(root, { head: '1'.repeat(40), count: 0, tree: new Map(), index: new Map() }); return '' }
    const repo = this.repositories.get(root)
    if (!repo) throw Object.assign(new Error('not a git repository'), { stderr: 'not a git repository' })
    if (args[0] === 'commit') return this.commit(root, repo)
    if (args[0] === 'config' || args[0] === 'check-ignore') return ''
    return this.reads(root, repo, args, options)
  }
  reads(root: string, repo: Repository, args: string[], options: { env?: Record<string, string>; input?: string; maxBuffer?: number }) {
    if (args[0] === 'rev-parse') return (args[1] === 'HEAD^{tree}' ? this.save(repo.tree) : repo.head) + '\n'
    if (args[0] === 'rev-list') return `${repo.count}\n`
    if (args[0] === 'ls-files') return this.listed(root, repo, args)
    if (args[0] === 'ls-tree') return [...repo.tree.keys()].join('\0') + '\0'
    if (args[0] === 'show') throw Object.assign(new Error('no committed instructions'), { status: 128 })
    return this.indexOrDiff(root, repo, args, options)
  }
  commit(root: string, repo: Repository) {
    if (this.env.GIT_AUTHOR_DATE === 'not-a-git-date') throw new Error('fatal: invalid date format: not-a-git-date')
    repo.tree = repo.index.size ? new Map(repo.index) : this.tree(root)
    repo.count++; repo.head = repo.count.toString(16).padStart(40, '0'); return ''
  }
  save(tree: Tree) {
    const key = createHash('sha1').update(JSON.stringify([...tree])).digest('hex')
    this.trees.set(key, new Map(tree)); return key
  }
  listed(root: string, repo: Repository, args: string[]) {
    const working = this.tree(root)
    const tracked = [...repo.tree.keys()]
    const others = [...working.keys()].filter(name => !repo.tree.has(name))
    const names = args.includes('--others') ? args.includes('--cached') ? [...tracked, ...others] : others : tracked
    return names.length ? names.join('\0') + '\0' : ''
  }
  indexOrDiff(root: string, repo: Repository, args: string[], options: { env?: Record<string, string>; input?: string; maxBuffer?: number }) {
    if (args[0] === 'read-tree') { repo.index = new Map(repo.tree); return '' }
    if (args[0] === 'add') { repo.index = this.tree(root, options.input?.split('\0').filter(Boolean)); return '' }
    if (args[0] === 'reset') { repo.index = new Map(); return '' }
    if (args[0] === 'write-tree') return this.save(repo.index) + '\n'
    if (args[0] === 'status') return this.status(root, repo)
    if (args[0] === 'diff') return this.diff(root, repo, args, options.maxBuffer)
    throw new Error(`unscripted lifecycle git ${JSON.stringify(args)}`)
  }
  status(root: string, repo: Repository) {
    const current = this.tree(root)
    return [...new Set([...repo.tree.keys(), ...current.keys()])].flatMap(name => {
      const before = repo.tree.get(name), after = current.get(name)
      if (JSON.stringify(before) === JSON.stringify(after)) return []
      return [`${before ? after ? ' M' : ' D' : '??'} ${name}\0`]
    }).join('')
  }
  diff(root: string, repo: Repository, args: string[], maxBuffer?: number) {
    const [left, right] = args.filter(arg => /^[a-f0-9]{40}$/.test(arg))
    const before = this.trees.get(left!) ?? repo.tree
    const after = this.trees.get(right!) ?? this.tree(root)
    if (args.includes('--cached')) return [...repo.index.keys()].join('\n')
    const deleted = [...before.keys()].filter(name => !after.has(name))
    if (args.includes('--diff-filter=D')) return deleted.join('\0') + (deleted.length ? '\0' : '')
    if (args.includes('--name-only')) return [...new Set([...before.keys(), ...after.keys()])].filter(name => JSON.stringify(before.get(name)) !== JSON.stringify(after.get(name))).join('\0')
    const patch = renderPatch(before, after)
    if (maxBuffer !== undefined && Buffer.byteLength(patch) > maxBuffer) throw new Error('ENOBUFS maxBuffer exceeded')
    return patch
  }
}

function renderPatch(before: Tree, after: Tree) {
  return [...new Set([...before.keys(), ...after.keys()])].flatMap(name => {
    const old = before.get(name), current = after.get(name)
    if (JSON.stringify(old) === JSON.stringify(current)) return []
    const mode = old && current && old.mode !== current.mode ? 'old mode 100644\nnew mode 100755\n' : ''
    return [`diff --git a/${name} b/${name}\n${mode}${current ? old ? '' : current.mode === 0o120000 ? 'new file mode 120000\n' : 'new file mode 100644\n' : 'deleted file mode 100644\n'}${changedLines(old?.text, current?.text)}`]
  }).join('') + (before.has('renamed.txt') && after.has('renamed-new.txt') ? 'rename from renamed.txt\nrename to renamed-new.txt\n' : '')
}

function changedLines(before?: string, after?: string) {
  const left = before?.trimEnd().split('\n') ?? [], right = after?.trimEnd().split('\n') ?? []
  let common = 0
  while (common < left.length && common < right.length && left[common] === right[common]) common++
  return left.slice(common).map(line => `-${line}\n`).join('') + right.slice(common).map(line => `+${line}\n`).join('')
}
