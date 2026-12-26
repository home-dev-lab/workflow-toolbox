import { posix, join, resolve } from 'node:path'
import { deepStrictEqual } from 'node:assert'
import { fixtureKey } from './fixture-path.js'
const { dirname } = posix

const absent = (file: string) => Object.assign(new Error(`ENOENT: ${file}`), { code: 'ENOENT' })

export function memoryFiles() {
  const files = new Map<string, string>()
  const directories = new Set(['/'])
  function mkdirSync(file: string, options?: { recursive?: boolean }) {
    file = fixtureKey(file)
    if (options?.recursive && dirname(file) !== file) mkdirSync(dirname(file), options)
    if (!directories.has(dirname(file))) throw absent(dirname(file))
    directories.add(file)
  }
  function writeFileSync(file: string, body: string) {
    file = fixtureKey(file)
    if (!directories.has(dirname(file))) throw absent(dirname(file))
    files.set(file, String(body))
  }
  function readFile(file: string, encoding?: string) {
    file = fixtureKey(file)
    if (!files.has(file)) throw absent(file)
    const body = files.get(file)!
    return encoding ? body : Buffer.from(body)
  }
  const fs = {
    mkdirSync, writeFileSync, readFileSync: readFile,
    existsSync: (file: string) => files.has(fixtureKey(file)) || directories.has(fixtureKey(file)),
    appendFileSync: (file: string, body: string) => writeFileSync(file, (files.get(fixtureKey(file)) ?? '') + body),
    statSync: (file: string) => { if (!files.has(fixtureKey(file))) throw absent(file); return { mtimeMs: 0 } },
    readdirSync: (file: string) => {
      file = fixtureKey(file)
      if (!directories.has(file)) throw absent(file)
      return [...new Set([...files.keys(), ...directories].filter((candidate) => candidate !== file && dirname(candidate) === file).map((candidate) => candidate.slice(file.length + 1)))]
    },
    realpathSync: (file: string) => resolve(file),
  }
  return { files, directories, fs }
}

type IndexFiles = { files: Map<string, string>; fs: { readFileSync: (file: string, encoding: 'utf8') => string | Buffer } }

export function memoryIndex(root: string, memory: IndexFiles) {
  const index = new Map<string, string>()
  const staged = new Set<string>()
  const tagged = new Map<string, string>()
  let branch = 'main'
  function stage(paths: string[]) {
    for (const [file, text] of memory.files) {
      const relative = file.slice(fixtureKey(root).length + 1)
      if (file.startsWith(`${fixtureKey(root)}/`) && (paths.includes('.') || paths.map(path => path.replace(/\\/g, '/')).includes(relative))) {
        index.set(relative, text); staged.add(relative)
      }
    }
  }
  function git(...args: string[]): string {
    if (args[0] === 'init') return ''
    if (args[0] === 'add') { stage(args.slice(1)); return '' }
    if (['-c', 'reset'].includes(args[0]!)) { staged.clear(); return '' }
    if (args[0] === 'checkout') { branch = args.at(-1)!; return '' }
    if (args[0] === 'tag') { for (const [file, text] of index) tagged.set(`${args[1]}:${file}`, text); return '' }
    if (args[0] === 'show') return index.get(args[1]!.slice(1)) ?? ''
    throw new Error(`Unscripted fixture git: ${JSON.stringify(args)}`)
  }
  const run = (program: string, args: string[], options: Record<string, unknown>, release = false) => {
    deepStrictEqual(program, 'git')
    deepStrictEqual(fixtureKey(String(options.cwd)), fixtureKey(root))
    return queryIndex(args, { ...options, cwd: root }, { root, index, staged, tagged, branch, release, read: (file) => memory.fs.readFileSync(join(root, file), 'utf8') as string })
  }
  return { git, run, index, staged }
}

type IndexState = { root: string; index: Map<string, string>; staged: Set<string>; tagged: Map<string, string>; branch: string; release: boolean; read: (file: string) => string }

function queryIndex(args: string[], options: Record<string, unknown>, state: IndexState): string {
  const { root, index } = state
  if (args[0] === 'ls-files') {
    deepStrictEqual(args, ['ls-files', '--error-unmatch', '--cached', '--', args[4]])
    deepStrictEqual(options, { cwd: root, stdio: 'ignore' })
    if (!index.has(args[4]!)) throw Object.assign(new Error('not tracked'), { status: 1 })
    return ''
  }
  if (args[0] === 'add') {
    deepStrictEqual(options, { cwd: root, stdio: 'ignore' })
    for (const file of args.slice(1)) index.set(file, state.read(file))
    return ''
  }
  const stdio = state.release || args[0] === 'rev-parse'
  deepStrictEqual(options, { cwd: root, encoding: 'utf8', ...(stdio ? { stdio: ['ignore', 'pipe', 'ignore'] } : {}) })
  return queryText(args, state)
}


function queryText(args: string[], state: IndexState): string {
  const { root, index, staged, branch } = state
  const key = JSON.stringify(args)
  if (key === '["rev-parse","--show-toplevel"]') return root + '\n'
  if (key === '["rev-parse","--abbrev-ref","HEAD"]') return branch + '\n'
  if (key === '["diff","--cached","--name-only"]') return [...staged].join('\n') + '\n'
  if (key === '["diff","--cached","-U0","--","plugin/CHANGELOG.md"]') return (index.get('plugin/CHANGELOG.md') ?? '').split('\n').map((line) => '+' + line).join('\n')
  if (key === '["tag","--list","workflow-toolbox--v*","--sort=-v:refname"]') return 'workflow-toolbox--v0.1.0\n'
  return showText(args, state)
}

function showText(args: string[], { index, tagged }: IndexState): string {
  if (args.length === 2 && args[0] === 'show') {
    const text = args[1]!.startsWith(':') ? index.get(args[1]!.slice(1)) : tagged.get(args[1]!)
    if (text === undefined) throw Object.assign(new Error('missing object'), { status: 128 })
    return text
  }
  throw new Error(`Unscripted production git: ${JSON.stringify(args)}`)
}
