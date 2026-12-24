import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { LifecycleGit } from './lifecycle-git-fixture.js'
import { fixtureKey } from './fixture-path.js'
import { createHash } from 'node:crypto'

export class PilotSuiteGit extends LifecycleGit {
  common = new Map<string, string>()

  override reads(root: string, repo: Parameters<LifecycleGit['reads']>[1], args: string[], options: Parameters<LifecycleGit['reads']>[3]): string {
    if (args[0] === 'worktree') return this.worktree(root, repo, args)
    if (args[0] === 'rev-parse') return this.revision(root, repo, args, options)
    if (args[0] === 'ls-tree') return this.listTree(repo, args)
    if (args[0] === 'cat-file') return this.blobText(repo, args.at(-1))
    if (args[0] === 'show') {
      const name = args.at(-1)!.split(':').slice(1).join(':')
      const file = repo.tree.get(name)
      if (file) return file.text
    }
    if (args[0] === 'diff' && args.includes('--cached')) {
      return this.staged(repo, args)
    }
    return super.reads(root, repo, args, options)
  }

  revision(root: string, repo: Parameters<LifecycleGit['reads']>[1], args: string[], options: Parameters<LifecycleGit['reads']>[3]) {
    if (args.includes('--git-common-dir')) return join(this.common.get(root) ?? root, '.git')
    // The product opens this path on disk. A memory key has no drive letter, and Windows would then look on the
    // current drive (D: on a runner whose temporary folder is on C:) and find no repository there.
    if (args.includes('--show-toplevel')) return (options as { cwd: string }).cwd.replace(/\\/g, '/')
    // As real git: HEAD names no commit until the first one, so the report edge cannot take a base.
    if (repo.count === 0 && args.some(arg => arg.startsWith('HEAD'))) {
      throw Object.assign(new Error("fatal: ambiguous argument 'HEAD': unknown revision"), { status: 128 })
    }
    return super.reads(root, repo, args, options)
  }

  blobText(repo: Parameters<LifecycleGit['reads']>[1], id: string | undefined) {
    return [...repo.tree.values()].find(file => this.blobId(file.text) === id)?.text ?? ''
  }

  blobId(text: string) { return createHash('sha1').update(text).digest('hex') }

  listTree(repo: Parameters<LifecycleGit['reads']>[1], args: string[]) {
    const rows = [...repo.tree].map(([name, file]) => args.includes('--name-only') ? name
      : `100644 blob ${this.blobId(file.text)}\t${name}`)
    const separator = args.includes('-z') ? '\0' : '\n'
    return rows.join(separator) + (rows.length ? separator : '')
  }

  staged(repo: Parameters<LifecycleGit['reads']>[1], args: string[]) {
    const names = [...new Set([...repo.tree.keys(), ...repo.index.keys()])]
      .filter(name => JSON.stringify(repo.tree.get(name)) !== JSON.stringify(repo.index.get(name)))
    const separator = args.includes('-z') ? '\0' : '\n'
    return names.join(separator) + (names.length ? separator : '')
  }

  override indexOrDiff(root: string, repo: Parameters<LifecycleGit['reads']>[1], args: string[], options: Parameters<LifecycleGit['reads']>[3]) {
    if (args[0] === 'add' && !options.input && !args.includes('-A')) {
      for (const [name, file] of this.tree(root, args.slice(1))) repo.index.set(name, file)
      return ''
    }
    return super.indexOrDiff(root, repo, args, options)
  }

  worktree(root: string, repo: Parameters<LifecycleGit['reads']>[1], args: string[]) {
    const target = fixtureKey(args.at(-1)!)
    mkdirSync(target, { recursive: true })
    for (const [name, file] of repo.tree) {
      mkdirSync(dirname(join(target, name)), { recursive: true })
      writeFileSync(join(target, name), file.text)
    }
    this.repositories.set(target, { ...repo, tree: new Map(repo.tree), index: new Map(repo.tree) })
    this.common.set(target, root)
    return ''
  }
}
