import { join, win32 } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { snapshotBoundsFixture } from './helpers/snapshot-bounds-fixture.js'
import { moduleSandbox } from './helpers/module-sandbox.js'

const fixtures: ReturnType<typeof snapshotBoundsFixture>[] = []
afterEach(() => { for (const sandbox of fixtures.splice(0)) sandbox.dispose() })

function fixture(tracked = true) {
  const sandbox = snapshotBoundsFixture(), { fs, rootDirectory: fixtureRoot } = sandbox
  fixtures.push(sandbox)
  const root = fs.mkdtempSync(join(fixtureRoot, 'snapshot-inputs-'))
  const repo = join(root, 'repo'), request = join(root, 'request.md')
  fs.mkdirSync(repo)
  fs.writeFileSync(request, 'Review this repository.')
  if (tracked) {
    fs.mkdirSync(join(repo, '.git'))
    fs.writeFileSync(join(repo, 'source.txt'), 'tracked source')
    sandbox.tracked.set(repo, ['source.txt'])
  }
  const run = vi.fn()
  const review = () => (sandbox.snapshot.withSecondOpinionSnapshot as (options: unknown, run: unknown) => Promise<unknown>)({ repo, repoSpelling: repo, request, route: 'astra' }, run)
  return { ...sandbox, repo, request, run, review }
}

it.each(['empty', 'directories', 'deleted', 'untracked-directory'] as const)('refuses a %s snapshot before calling the model', async mode => {
  const f = fixture(mode === 'deleted' || mode === 'untracked-directory')
  if (mode === 'directories') f.fs.mkdirSync(join(f.repo, 'empty-directory'))
  if (mode === 'deleted') f.fs.rmSync(join(f.repo, 'source.txt'))
  if (mode === 'untracked-directory') f.tracked.set(f.repo, [])
  await expect(f.review()).rejects.toThrow('SNAPSHOT_EMPTY: snapshot contains zero files')
  expect(f.run).not.toHaveBeenCalled()
})

it.each(['absolute', 'dot-relative', 'relative'] as const)('refuses an omitted %s request path before calling the model', async spelling => {
  const f = fixture()
  f.fs.mkdirSync(join(f.repo, 'reports'))
  f.fs.writeFileSync(join(f.repo, 'reports', 'review.md'), 'untracked report')
  const named = spelling === 'absolute' ? join(f.repo, 'reports', 'review.md') : `${spelling === 'dot-relative' ? './' : ''}reports/review.md`
  f.fs.writeFileSync(f.request, `Review \`${named}\`.`)
  await expect(f.review()).rejects.toThrow('absent from snapshot')
  expect(f.run).not.toHaveBeenCalled()
})

it('admits an explicitly named input that does not exist in the source', async () => {
  const f = fixture()
  f.fs.writeFileSync(f.request, 'Review ./missing.md')
  await f.review()
  expect(f.run).toHaveBeenCalledOnce()
})

it('admits ordinary slash-joined prose and paths absent from the source', async () => {
  const f = fixture()
  f.fs.writeFileSync(join(f.repo, 'README.md'), 'tracked readme')
  f.tracked.get(f.repo)!.push('README.md')
  const text = 'Check the read/write path and pass/fail counts, and/or the `README.md` plus src/x.ts and see https://example.com/a/b.'
  const { snapshotRequestPathRefusal } = f.load(join(f.root, 'second-opinion-request-paths.mjs')) as {
    snapshotRequestPathRefusal: (snapshot: unknown, text: string) => string | null;
  }
  expect(snapshotRequestPathRefusal({ originalRepo: f.repo, rewrite: (named: string) => named }, text)).toBeNull()
  f.fs.writeFileSync(f.request, text)
  await f.review()
  expect(f.run).toHaveBeenCalledOnce()
})

it('admits a named directory omitted from a tracked-only snapshot', async () => {
  const f = fixture()
  f.fs.mkdirSync(join(f.repo, 'reports'))
  f.fs.writeFileSync(f.request, 'Review ./reports')
  await f.review()
  expect(f.run).toHaveBeenCalledOnce()
})

it('copies non-Git input files through the named bounded filesystem fallback', async () => {
  const f = fixture(false)
  f.fs.mkdirSync(join(f.repo, 'nested'))
  f.fs.writeFileSync(join(f.repo, 'nested', 'notes.md'), 'filesystem input')
  f.fs.writeFileSync(join(f.repo, 'nested', '.git'), 'excluded metadata')
  const progress = vi.fn()
  await (f.snapshot.withSecondOpinionSnapshot as (options: unknown, run: unknown) => Promise<unknown>)({
    repo: f.repo, repoSpelling: f.repo, request: f.request, route: 'astra', snapshotOptions: { onProgress: progress },
  }, ({ repo }: { repo: string }) => {
    expect(f.fs.readFileSync(join(repo, 'nested', 'notes.md'), 'utf8')).toBe('filesystem input')
    expect(f.fs.existsSync(join(repo, 'nested', '.git'))).toBe(false)
  })
  expect(progress).toHaveBeenCalledWith('SNAPSHOT_FALLBACK: not a git work tree; bounded filesystem walk')
})

it('refuses a bare filename omitted from the snapshot', async () => {
  const f = fixture()
  f.fs.writeFileSync(join(f.repo, 'review.md'), 'untracked')
  f.fs.writeFileSync(f.request, 'Review `review.md`.')
  await expect(f.review()).rejects.toThrow('absent from snapshot')
  expect(f.run).not.toHaveBeenCalled()
})

it('admits tracked inputs, including zero-byte files and names containing spaces', async () => {
  const f = fixture()
  f.fs.writeFileSync(join(f.repo, 'source.txt'), '')
  f.fs.writeFileSync(join(f.repo, 'two words.md'), 'tracked')
  f.tracked.get(f.repo)!.push('two words.md')
  f.fs.writeFileSync(f.request, `Review \`${join(f.repo, 'two words.md')}\` and ./source.txt`)
  await f.review()
  expect(f.run).toHaveBeenCalledOnce()
})

function windowsRequestFixture(originalRepo = 'C:\\review\\repo', requestRepo = originalRepo, links: Record<string, string> = {}) {
  const named = win32.join(requestRepo, 'reports', 'two words.md')
  const tracked = win32.join(requestRepo, 'source.txt')
  const canonical = (file: string) => win32.normalize(file).replace(requestRepo, originalRepo)
  const files = new Set([named, tracked, 'C:\\snapshot\\source.txt', ...Object.keys(links)].map(canonical))
  const filesystem = {
    existsSync: (file: string) => files.has(canonical(file)),
    statSync: () => ({ isFile: () => true }),
    realpathSync: Object.assign((file: string) => file, { native: (file: string) => links[canonical(file)] ?? canonical(file) }),
  }
  const sandbox = moduleSandbox({ 'node:path': win32, 'node:fs': filesystem }, { process: { platform: 'win32' } })
  const bounds = snapshotBoundsFixture(); fixtures.push(bounds)
  const { snapshotRequestPathRefusal } = sandbox.load(join(bounds.root, 'second-opinion-request-paths.mjs')) as {
    snapshotRequestPathRefusal: (snapshot: unknown, text: string) => string | null;
  }
  const snapshot = { originalRepo, rewrite: (file: string) => file.replace(originalRepo, 'C:\\snapshot') }
  return { named, tracked, snapshot, refuse: (text: string) => snapshotRequestPathRefusal(snapshot, text) }
}

it.each(['absolute-backslash', 'absolute-slash', 'relative-backslash', 'dot-relative-backslash', 'relative-slash', 'unc'])(
  'refuses an omitted Windows %s input with an injected native path implementation', spelling => {
    const f = windowsRequestFixture(spelling === 'unc' ? '\\\\server\\share\\repo' : undefined)
    const names: Record<string, string> = {
      'absolute-backslash': f.named, 'absolute-slash': f.named.replaceAll('\\', '/'),
      'relative-backslash': 'reports\\two words.md', 'dot-relative-backslash': '.\\reports\\two words.md',
      'relative-slash': 'reports/two words.md', unc: f.named,
    }
    expect(f.refuse(`Review \`${names[spelling]}\`.`)).toContain('SNAPSHOT_REQUEST_PATH:')
    const named = names[spelling]!
    const expected = win32.isAbsolute(named) ? named : `${f.snapshot.originalRepo}\\${named}`
    expect(f.refuse(`Review \`${named}\`.`)).toContain(`${expected} absent from snapshot`)
  },
)

it('admits tracked Windows inputs and ignores URLs, prose and nonexistent source paths', () => {
  const f = windowsRequestFixture()
  expect(f.refuse(`Review \`${f.tracked}\`, \`${f.tracked.replaceAll('\\', '/')}\` and ./source.txt; read/write and https://example.com/a/b and ./missing.md.`)).toBeNull()
})

it('refuses an omitted Windows short-name input while admitting a tracked short-name input', () => {
  const f = windowsRequestFixture('C:\\Users\\longname\\Temp\\x\\repo', 'C:\\Users\\LONGNA~1\\Temp\\x\\repo')
  expect(f.refuse(`Review \`${f.named}\`.`)).toContain('SNAPSHOT_REQUEST_PATH:')
  expect(f.refuse(`Review \`${f.named}\`.`)).toContain(`${f.named} absent from snapshot`)
  expect(f.refuse(`Review \`${f.tracked}\`.`)).toBeNull()
})

it('refuses omitted Windows junction spellings even when the target is outside or tracked', () => {
  const links = { 'C:\\repo\\out\\secret.md': 'C:\\outside\\secret.md', 'C:\\repo\\alias\\source.txt': 'C:\\repo\\source.txt' }
  const f = windowsRequestFixture('C:\\repo', 'C:\\repo', links)
  for (const named of Object.keys(links)) {
    expect(f.refuse(`Review \`${named}\`.`)).toContain('SNAPSHOT_REQUEST_PATH:')
    expect(f.refuse(`Review \`${named}\`.`)).toContain(`${named} absent from snapshot`)
  }
})
