import { join, resolve } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { lifecycleSandbox } from './helpers/lifecycle-sandbox.js'

const sandbox = lifecycleSandbox()
const modules = resolve(import.meta.dirname, '../../../../plugin/bin/lib')
const { fs } = sandbox
const mkdtempSync = (prefix: string) => fs.mkdtempSync(prefix)
const tmpdir = () => '/fixture'
const mkdirSync = (...args: Parameters<typeof fs.mkdirSync>) => fs.mkdirSync(...args)
const readFileSync = fs.readFileSync
const rmSync = fs.rmSync
const writeFileSync = fs.writeFileSync
const runPilot = (...args: unknown[]) => (sandbox.load(join(modules, 'pilot-runner-core.mjs')).runPilot as (...args: unknown[]) => Promise<unknown>)(...args)
const selectionModule = () => sandbox.load(join(modules, 'lifecycle-selection.mjs'))
const assertCleanPilotStart = (dir: string) => (selectionModule().assertCleanPilotStart as (dir: string) => void)(dir)
const selectDeliveryPaths = (dir: string, baseline: unknown) => (selectionModule().selectDeliveryPaths as (dir: string, baseline: unknown) => unknown)(dir, baseline)
const stageDeliverySelection = (dir: string, selection: unknown) => (selectionModule().stageDeliverySelection as (dir: string, selection: unknown) => void)(dir, selection)
const artefactIdentitiesAtStart = (dir: string) => (sandbox.load(join(modules, 'lifecycle-report-edge.mjs')).artefactIdentitiesAtStart as (dir: string) => { untracked: unknown })(dir)
type Repository = { dirty: boolean; delivered: boolean; staged: string }
const repositories = new Map<string, Repository>()
const roots: string[] = []

afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function git(root: string, ...args: string[]) {
  const repo = repositories.get(root)!
  const responses: Record<string, string> = {
    '["diff","--cached","--binary"]': repo.dirty ? 'staged release patch\n' : '',
    '["diff","--cached","--name-only","-z"]': repo.staged,
    '["diff","--cached","--name-only"]': repo.staged.replaceAll('\0', '\n'),
    '["rev-parse","HEAD"]': '0123456789abcdef0123456789abcdef01234567\n',
    '["status","--porcelain=v1","-z"]': repo.delivered ? '?? owner notes.txt\0' : `${repo.dirty ? 'M  release config.json\0 M source.txt\0' : ''}?? owner notes.txt\0`,
    '["ls-files","--others","--exclude-standard"]': 'owner notes.txt\n',
    '["ls-tree","-r","--name-only","-z","HEAD"]': 'new delivery.txt\0release config.json\0source.txt\0',
    '["show","HEAD:source.txt"]': 'run change\n', '["show","HEAD:new delivery.txt"]': 'new run file\n',
  }
  if (JSON.stringify(args) === '["commit","-qm","delivery"]') { repo.delivered = true; repo.staged = ''; return '' }
  if (args[0] === 'config' && args[1] === 'core.hooksPath') return ''
  const output = responses[JSON.stringify(args)]
  if (output === undefined) throw new Error(`unscripted git ${JSON.stringify(args)}`)
  return output
}

function fixture(dirty = true) {
  const root = mkdtempSync(join(tmpdir(), 'wt-dirty-start-')); roots.push(root)
  const dir = join(root, 'repo'); mkdirSync(dir)
  repositories.set(dir, { dirty, delivered: false, staged: dirty ? 'release config.json\0' : '' })
  mkdirSync(join(dir, '.git')); writeFileSync(join(dir, '.git', 'index'), 'original index bytes')
  writeFileSync(join(dir, '.gitignore'), '.lane/\n')
  writeFileSync(join(dir, 'release config.json'), 'base release\n')
  writeFileSync(join(dir, 'source.txt'), 'base source\n')
  if (dirty) {
    writeFileSync(join(dir, 'release config.json'), 'staged release\n')
    writeFileSync(join(dir, 'source.txt'), 'unstaged owner edit\n')
  }
  writeFileSync(join(dir, 'owner notes.txt'), 'owner scratch\n')
  const cardFile = join(root, 'card.md'); const contract = join(root, 'contract.md')
  writeFileSync(cardFile, 'Route: LITE\n## Definition of done\n- preserve owner work\n')
  writeFileSync(contract, '# Contract\n')
  return { root, dir, cardFile, contract }
}

sandbox.childProcess.execFileSync = (command: string, args: string[], options: Record<string, unknown>) => {
  expect(command).toBe('git')
  const dir = String(options.cwd), repo = repositories.get(dir)!
  expect(repo).toBeDefined()
  const outputs: Record<string, string> = {
    '["diff","--cached","--name-only","-z","HEAD","--"]': repo.dirty ? 'release config.json\0' : '',
    '["diff","--name-only","-z","--"]': repo.dirty ? 'source.txt\0' : '',
    '["ls-files","--cached","--others","-z"]': 'release config.json\0source.txt\0owner notes.txt\0',
    '["ls-files","--cached","-z"]': 'release config.json\0source.txt\0',
    '["ls-files","--others","--exclude-standard","-z"]': fs.existsSync(join(dir, 'new delivery.txt')) ? 'owner notes.txt\0new delivery.txt\0' : 'owner notes.txt\0',
    '["diff","--no-renames","--name-only","-z","HEAD","--"]': 'source.txt\0',
  }
  if (args[0] === 'add') {
    expect(args).toEqual(['add', '-A', '--force', '--pathspec-from-file=-', '--pathspec-file-nul'])
    expect(options.input).toBe('new delivery.txt\0release config.json\0source.txt\0')
    repo.staged = 'new delivery.txt\0source.txt\0'; return ''
  }
  const output = outputs[JSON.stringify(args)]
  if (output === undefined) throw new Error(`unscripted production git ${JSON.stringify(args)}`)
  return output
}
;(sandbox.load(join(modules, 'host/lifecycle-delivery.mjs')).lifecycleDeliveryHost as { git: typeof sandbox.childProcess.execFileSync }).git = sandbox.childProcess.execFileSync

function ownerState(dir: string) {
  return {
    index: readFileSync(join(dir, '.git', 'index')),
    staged: git(dir, 'diff', '--cached', '--binary'),
    status: git(dir, 'status', '--porcelain=v1', '-z'),
    head: git(dir, 'rev-parse', 'HEAD'),
    release: readFileSync(join(dir, 'release config.json'), 'utf8'),
    source: readFileSync(join(dir, 'source.txt'), 'utf8'),
    scratch: readFileSync(join(dir, 'owner notes.txt'), 'utf8'),
  }
}

function directRun(f: ReturnType<typeof fixture>, query: ReturnType<typeof vi.fn>) {
  return runPilot({ card: 'fixture', cardFile: f.cardFile, contract: f.contract, dir: f.dir, archiveRoot: f.root, hard: false }, {
    query, log: () => {}, rules: [], env: {}, setTimer: () => 0, clearTimer: () => {},
    decisionStateRoot: join(f.root, 'decisions'),
    resolvePilotModels: () => ({ pilot: { value: 'sonnet', effective: 'sonnet' } }),
    prepareSdkRole: () => ({ pluginPaths: [], lsp: { available: false, reason: 'fixture' } }),
  })
}

it('direct run refuses staged and unstaged owner paths together without changing any owner state', async () => {
  const f = fixture(); const before = ownerState(f.dir)
  const query = vi.fn(() => { throw new Error('query must not start') })
  await expect(directRun(f, query)).rejects.toThrow(
    /staged or tracked modifications: .*release config\.json.*source\.txt.*commit them or move them aside, then relaunch/,
  )
  expect(query).not.toHaveBeenCalled()
  expect(ownerState(f.dir)).toEqual(before)
  expect(git(f.dir, 'ls-files', '--others', '--exclude-standard')).toBe('owner notes.txt\n')
})

it('failed direct-run admission preserves the exact prior index even when a rejecting commit hook is installed', async () => {
  const f = fixture(); const before = ownerState(f.dir)
  const hooks = join(f.root, 'hooks'); mkdirSync(hooks)
  writeFileSync(join(hooks, 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  git(f.dir, 'config', 'core.hooksPath', hooks)
  const query = vi.fn(() => { throw new Error('query must not start') })
  await expect(directRun(f, query)).rejects.toThrow(/SDK pilot preflight failed: staged or tracked modifications/)
  expect(ownerState(f.dir)).toEqual(before)
  expect(git(f.dir, 'diff', '--cached', '--name-only', '-z')).toBe('release config.json\0')
  expect(query).not.toHaveBeenCalled()
})

it('untracked owner scratch passes clean preflight and stays outside the real delivery commit', () => {
  const f = fixture(false)
  const before = readFileSync(join(f.dir, '.git', 'index'))
  expect(() => assertCleanPilotStart(f.dir)).not.toThrow()
  const baseline = artefactIdentitiesAtStart(f.dir).untracked
  expect(readFileSync(join(f.dir, '.git', 'index'))).toEqual(before)
  writeFileSync(join(f.dir, 'source.txt'), 'run change\n')
  writeFileSync(join(f.dir, 'new delivery.txt'), 'new run file\n')
  const selection = selectDeliveryPaths(f.dir, baseline)
  stageDeliverySelection(f.dir, selection)
  const staged = git(f.dir, 'diff', '--cached', '--name-only', '-z')
  git(f.dir, 'commit', '-qm', 'delivery')
  expect(git(f.dir, 'ls-tree', '-r', '--name-only', '-z', 'HEAD').split('\0')).not.toContain('owner notes.txt')
  expect(staged).toBe('new delivery.txt\0source.txt\0')
  expect(git(f.dir, 'show', 'HEAD:source.txt')).toBe('run change\n')
  expect(git(f.dir, 'show', 'HEAD:new delivery.txt')).toBe('new run file\n')
  expect(git(f.dir, 'diff', '--cached', '--name-only')).toBe('')
  expect(git(f.dir, 'status', '--porcelain=v1', '-z')).toBe('?? owner notes.txt\0')
  expect(readFileSync(join(f.dir, 'owner notes.txt'), 'utf8')).toBe('owner scratch\n')
})
