import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { snapshotBoundsFixture } from './helpers/snapshot-bounds-fixture.js'
import { fixtureRoot } from './helpers/fixture-path.js'

function fixture(tracked = true) {
  const sandbox = snapshotBoundsFixture(), { fs } = sandbox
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

it('refuses an explicitly named nonexistent input', async () => {
  const f = fixture()
  f.fs.writeFileSync(f.request, 'Review ./missing.md')
  await expect(f.review()).rejects.toThrow('SNAPSHOT_REQUEST_PATH:')
  expect(f.run).not.toHaveBeenCalled()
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
