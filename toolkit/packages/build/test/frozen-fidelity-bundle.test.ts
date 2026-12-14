import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { fidelityMemory } from './helpers/fidelity-memory.js'

const memory = vi.hoisted(() => ({ current: undefined as ReturnType<typeof fidelityMemory> | undefined }))
vi.mock('node:fs', async () => {
  const { fidelityMemory } = await import('./helpers/fidelity-memory.js')
  memory.current = fidelityMemory()
  return { ...memory.current.fs, default: memory.current.fs }
})
vi.mock('node:child_process', () => ({ execFileSync: (...args: unknown[]) => memory.current!.execFileSync(...args) }))
vi.mock('node:crypto', async importOriginal => ({
  ...await importOriginal<Record<string, unknown>>(), randomUUID: () => '00000000-0000-4000-8000-000000000001',
}))
vi.mock('../../../../plugin/bin/lib/host/lane-host-dir.mjs', () => ({
  laneHostDir: (root: string) => join(root, 'host-state'),
  readWorktreeRegular: (file: string, encoding: unknown) => memory.current!.fs.readFileSync(file, encoding),
}))
// @ts-expect-error plugin runtime helper
import { freezeFidelityBundle, verifyFidelityBundle } from '../../../../plugin/bin/lib/frozen-fidelity-bundle.mjs'
// @ts-expect-error ESM runtime module
import { laneHostDir } from '../../../../plugin/bin/lib/host/lane-host-dir.mjs'

const roots: string[] = []
const tmpdir = () => resolve(sep, 'scratch')
afterEach(() => roots.splice(0).forEach((root) => { try { rmSync(laneHostDir(root), { recursive: true, force: true }) } catch {} rmSync(root, { recursive: true, force: true }) }))

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(',')}}`
  return JSON.stringify(value)
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'wt-fidelity-')); roots.push(root)
  const git = memory.current!.repository(root)
  mkdirSync(join(root, '.lane'), { recursive: true })
  writeFileSync(join(root, '.lane', 'typecheck.log'), 'typecheck\nEXIT=0\n')
  mkdirSync(laneHostDir(root), { recursive: true }); writeFileSync(join(laneHostDir(root), 'tdd-run.log'), 'lane\nEXIT=0\n')
  writeFileSync(join(root, '.lane', 'tdd-report.md'), '## Implemented\n- lock\n')
  writeFileSync(join(root, '.lane', 'pilot-report.md'), '## Implemented\n- final\n')
  git('init', '-q'); git('add', '.'); git('commit', '-qm', 'base')
  const head = git('rev-parse', 'HEAD').stdout.trim()
  writeFileSync(join(root, '.lane', 'summary.json'), JSON.stringify({ commit: head }))
  const bundle = mkdtempSync(join(tmpdir(), 'wt-fidelity-bundle-')); roots.push(bundle)
  const files = ['.lane/typecheck.log', '.lane/tdd-run.log', '.lane/tdd-report.md', '.lane/pilot-report.md', '.lane/summary.json']
  const manifest = freezeFidelityBundle({ root, outDir: bundle, card: '186', session: 'sdk-1', base: head, head, files })
  return { root, bundle, manifest, files, git }
}

function writeManifest(bundle: string, manifest: unknown) {
  writeFileSync(join(bundle, 'fidelity-manifest.json'), canonical(manifest))
}

it('round-trips canonical typed fidelity evidence', () => {
  const { root, bundle, manifest } = fixture()
  expect(readFileSync(join(bundle, 'fidelity-manifest.json'), 'utf8')).toBe(canonical(manifest))
  expect(manifest.files.map((file: { kind: string }) => file.kind)).toEqual(['report', 'commit', 'report', 'lane', 'gate'])
  expect(verifyFidelityBundle({ root, dir: bundle, requireCleanTree: true, requireHead: true })).toMatchObject({ card: '186', session: 'sdk-1' })
})

it('SDK quality lock: round-trips a typed quality receipt', () => {
  const { root, manifest } = fixture()
  writeFileSync(join(root, '.lane', 'quality.log'), 'quality\nEXIT=0\n')
  const bundle = mkdtempSync(join(tmpdir(), 'wt-quality-fidelity-')); roots.push(bundle)
  const frozen = freezeFidelityBundle({ root, outDir: bundle, card: 'fixture', session: 'quality', base: manifest.base, head: manifest.head, files: ['.lane/quality.log'] })
  expect(frozen.files[0]).toMatchObject({ kind: 'gate', exit: '0' })
  expect(verifyFidelityBundle({ root, dir: bundle })).toMatchObject({ session: 'quality' })
})

it('requires the fidelity base to be a full commit SHA that exists in the repository', () => {
  const { root, bundle, manifest, files } = fixture()
  const symbolic = mkdtempSync(join(tmpdir(), 'wt-fidelity-symbolic-base-')); roots.push(symbolic)
  expect(() => freezeFidelityBundle({ root, outDir: symbolic, card: '186', session: 'sdk-1', base: 'develop', head: manifest.head, files })).toThrow('base must be a full 40-hex commit SHA')
  const absent = 'f'.repeat(40)
  const missing = mkdtempSync(join(tmpdir(), 'wt-fidelity-missing-base-')); roots.push(missing)
  expect(() => freezeFidelityBundle({ root, outDir: missing, card: '186', session: 'sdk-1', base: absent, head: manifest.head, files })).toThrow(`base commit does not exist in repository: ${absent}`)

  const forged = JSON.parse(readFileSync(join(bundle, 'fidelity-manifest.json'), 'utf8'))
  forged.base = 'develop'; writeManifest(bundle, forged)
  expect(() => verifyFidelityBundle({ root, dir: bundle })).toThrow('base must be a full 40-hex commit SHA')
  forged.base = absent; writeManifest(bundle, forged)
  expect(() => verifyFidelityBundle({ root, dir: bundle })).toThrow(`base commit does not exist in repository: ${absent}`)
})

it('B1 lock: refuses a typed entry whose fields no longer match its receipt', () => {
  const { root, bundle } = fixture()
  const manifest = JSON.parse(readFileSync(join(bundle, 'fidelity-manifest.json'), 'utf8'))
  manifest.files.find((file: { kind: string }) => file.kind === 'gate').kind = 'report'
  writeManifest(bundle, manifest)
  expect(() => verifyFidelityBundle({ root, dir: bundle })).toThrow('invalid fidelity manifest entry')
})

it.each([
  ['unknown kind', (manifest: { files: Array<Record<string, unknown>> }) => { manifest.files[0]!.kind = 'invented' }, 'invalid fidelity manifest entry'],
  ['extra field', (manifest: { files: Array<Record<string, unknown>> }) => { manifest.files[0]!.extra = true }, 'invalid fidelity manifest entry'],
  ['duplicate name', (manifest: { files: Array<Record<string, unknown>> }) => { manifest.files[1]!.name = manifest.files[0]!.name }, 'duplicate fidelity manifest entry name'],
  ['commit head mismatch', (manifest: { files: Array<Record<string, unknown>> }) => { manifest.files.find((file) => file.kind === 'commit')!.head = 'different' }, 'commit head differs from manifest head'],
])('H4 schema lock: refuses %s', (_name, mutate, expected) => {
  const { root, bundle } = fixture()
  const manifest = JSON.parse(readFileSync(join(bundle, 'fidelity-manifest.json'), 'utf8'))
  mutate(manifest)
  manifest.signature = manifest.signature
  writeManifest(bundle, manifest)
  expect(() => verifyFidelityBundle({ root, dir: bundle })).toThrow(expected)
})

it('refuses unknown freeze inputs unless explicitly classified as other', () => {
  const { root, manifest } = fixture()
  writeFileSync(join(root, '.lane', 'notes.txt'), 'notes\n')
  const refused = mkdtempSync(join(tmpdir(), 'wt-fidelity-refused-')); roots.push(refused)
  expect(() => freezeFidelityBundle({ root, outDir: refused, card: '186', session: 'sdk-1', base: manifest.base, head: manifest.head, files: ['.lane/notes.txt'] })).toThrow('unknown fidelity bundle input')
  const accepted = mkdtempSync(join(tmpdir(), 'wt-fidelity-other-')); roots.push(accepted)
  expect(freezeFidelityBundle({ root, outDir: accepted, card: '186', session: 'sdk-1', base: manifest.base, head: manifest.head, files: ['.lane/notes.txt'], otherFiles: ['.lane/notes.txt'] }).files[0].kind).toBe('other')
})

it('H5 semantic lock: refuses custom gate logs at freeze unless explicitly classified as other', () => {
  const { root, manifest } = fixture(); writeFileSync(join(root, '.lane', 'custom.log'), 'custom\nEXIT=0\n')
  const refused = mkdtempSync(join(tmpdir(), 'wt-fidelity-custom-refused-')); roots.push(refused)
  expect(() => freezeFidelityBundle({ root, outDir: refused, card: '186', session: 'sdk-1', base: manifest.base, head: manifest.head, files: ['.lane/custom.log'] })).toThrow('unknown fidelity bundle input')
  const accepted = mkdtempSync(join(tmpdir(), 'wt-fidelity-custom-other-')); roots.push(accepted)
  expect(freezeFidelityBundle({ root, outDir: accepted, card: '186', session: 'sdk-1', base: manifest.base, head: manifest.head, files: ['.lane/custom.log'], otherFiles: ['.lane/custom.log'] }).files[0].kind).toBe('other')
})

it.each([
  ['custom gate name', (file: Record<string, unknown>) => { file.name = '.lane/custom.log' }],
  ['non-integer exit', (file: Record<string, unknown>) => { file.exit = 'ok' }],
])('H5 semantic lock: verifier refuses %s', (_name, mutate) => {
  const { root, bundle } = fixture(); const manifest = JSON.parse(readFileSync(join(bundle, 'fidelity-manifest.json'), 'utf8'))
  mutate(manifest.files.find((file: { kind: string }) => file.kind === 'gate')); writeManifest(bundle, manifest)
  expect(() => verifyFidelityBundle({ root, dir: bundle })).toThrow('invalid fidelity manifest entry')
})

it('H5 semantic lock: verifier refuses a phase outside the lifecycle enum', () => {
  const { root, bundle } = fixture(); const manifest = JSON.parse(readFileSync(join(bundle, 'fidelity-manifest.json'), 'utf8'))
  manifest.files.find((file: { kind: string }) => file.kind === 'lane').phase = 'banana'; writeManifest(bundle, manifest)
  expect(() => verifyFidelityBundle({ root, dir: bundle })).toThrow('invalid fidelity manifest entry')
})

it('H5 semantic lock: verifier checks top-level scalar types', () => {
  const { root, bundle } = fixture(); const manifest = JSON.parse(readFileSync(join(bundle, 'fidelity-manifest.json'), 'utf8'))
  manifest.card = { id: '186' }; writeManifest(bundle, manifest)
  expect(() => verifyFidelityBundle({ root, dir: bundle })).toThrow('invalid fidelity manifest')
})

it('B2 lock: refuses an entry from another snapshot', () => {
  const { root, bundle } = fixture()
  const manifest = JSON.parse(readFileSync(join(bundle, 'fidelity-manifest.json'), 'utf8'))
  manifest.files[0].snapshot = 'another-snapshot'
  writeManifest(bundle, manifest)
  expect(() => verifyFidelityBundle({ root, dir: bundle })).toThrow('invalid fidelity manifest entry')
})

it('B3 lock: refuses swapped names even when the manifest remains canonical', () => {
  const { root, bundle } = fixture()
  const manifest = JSON.parse(readFileSync(join(bundle, 'fidelity-manifest.json'), 'utf8'))
  const first = manifest.files[0].name
  manifest.files[0].name = manifest.files[1].name
  manifest.files[1].name = first
  writeManifest(bundle, manifest)
  expect(() => verifyFidelityBundle({ root, dir: bundle })).toThrow('invalid fidelity manifest entry')
})

it('B4 lock: records a contained link and refuses an escaping input link without reading it', () => {
  const { root, files } = fixture()
  symlinkSync('typecheck.log', join(root, '.lane', 'inside.log'))
  const contained = mkdtempSync(join(tmpdir(), 'wt-fidelity-contained-')); roots.push(contained)
  const head = readFileSync(join(root, '.lane', 'summary.json'), 'utf8').match(/[a-f0-9]{40,64}/)![0]
  const manifest = freezeFidelityBundle({ root, outDir: contained, card: '186', session: 'sdk-1', base: head, head, files: [...files, '.lane/inside.log'], otherFiles: ['.lane/inside.log'] })
  expect(manifest.files.find((file: { name: string }) => file.name === '.lane/inside.log')).toMatchObject({ kind: 'symlink', target: 'typecheck.log' })
  expect(verifyFidelityBundle({ root, dir: contained })).toBeTruthy()
  const outside = mkdtempSync(join(tmpdir(), 'wt-fidelity-outside-')); roots.push(outside)
  const outsideFile = join(outside, 'outside.log'); writeFileSync(outsideFile, 'outside\n')
  symlinkSync(outsideFile, join(root, '.lane', 'outside.log'))
  const escaped = mkdtempSync(join(tmpdir(), 'wt-fidelity-escaped-')); roots.push(escaped)
  expect(() => freezeFidelityBundle({ root, outDir: escaped, card: '186', session: 'sdk-1', base: head, head, files: ['.lane/outside.log'], otherFiles: ['.lane/outside.log'] })).toThrow('symlink escapes root: .lane/outside.log')
})

it('H6-2 lock: symlinks require the same explicit other-file classification as regular files', () => {
  const { root, manifest } = fixture()
  symlinkSync('typecheck.log', join(root, '.lane', 'custom.log'))
  const refused = mkdtempSync(join(tmpdir(), 'wt-fidelity-symlink-refused-')); roots.push(refused)
  expect(() => freezeFidelityBundle({ root, outDir: refused, card: '186', session: 'sdk-1', base: manifest.base, head: manifest.head, files: ['.lane/custom.log'] })).toThrow('unknown fidelity bundle input')
  const accepted = mkdtempSync(join(tmpdir(), 'wt-fidelity-symlink-other-')); roots.push(accepted)
  const frozen = freezeFidelityBundle({ root, outDir: accepted, card: '186', session: 'sdk-1', base: manifest.base, head: manifest.head, files: ['.lane/custom.log'], otherFiles: ['.lane/custom.log'] })
  expect(frozen.files[0]).toMatchObject({ kind: 'symlink', evidence: 'other', target: 'typecheck.log' })
  expect(verifyFidelityBundle({ root, dir: accepted })).toBeTruthy()
  const forged = JSON.parse(readFileSync(join(accepted, 'fidelity-manifest.json'), 'utf8'))
  forged.files[0].evidence = 'gate'; writeManifest(accepted, forged)
  expect(() => verifyFidelityBundle({ root, dir: accepted })).toThrow('invalid fidelity manifest entry')
  symlinkSync('typecheck.log', join(root, '.lane', 'lint.log'))
  const recognized = mkdtempSync(join(tmpdir(), 'wt-fidelity-symlink-recognized-')); roots.push(recognized)
  const recognizedManifest = freezeFidelityBundle({ root, outDir: recognized, card: '186', session: 'sdk-1', base: manifest.base, head: manifest.head, files: ['.lane/lint.log'] })
  expect(recognizedManifest.files[0]).toMatchObject({ kind: 'symlink', evidence: 'gate', target: 'typecheck.log' })
  expect(verifyFidelityBundle({ root, dir: recognized })).toBeTruthy()
})

it('only enforces tree and head identity when their verify flags are requested', () => {
  const { root, bundle, git } = fixture()
  writeFileSync(join(root, 'changed.txt'), 'changed\n')
  expect(verifyFidelityBundle({ root, dir: bundle })).toBeTruthy()
  expect(() => verifyFidelityBundle({ root, dir: bundle, requireCleanTree: true })).toThrow('tree identity no longer matches root')
  git('add', 'changed.txt'); git('commit', '-qm', 'changed')
  expect(() => verifyFidelityBundle({ root, dir: bundle, requireHead: true })).toThrow('head identity no longer matches root')
})
