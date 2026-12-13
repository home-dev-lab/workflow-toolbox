import { expect, it } from 'vitest'
import { postdiffFixture } from './helpers/postdiff-fixture.js'

  it('snapshot writes the current porcelain status to the given file', () => {
    const f = postdiffFixture()
    f.write('wip.txt', 'work in progress\n'); f.status('?? wip.txt\0')
    expect(f.snapshot().status).toBe(0)
    expect(f.fs.readFileSync(`${f.root}/before.txt`, 'utf8')).toContain('wip.txt')
  })

  it('RED then GREEN: flags a file the lane touched OUTSIDE the briefed paths', () => {
    const f = postdiffFixture()
    f.write('wip.txt', 'pilot wip\n'); f.status('?? wip.txt\0'); f.snapshot()
    f.write('src/module.ts', 'export const x = 1\n')
    f.write('unrelated-test.ts', 'it("x", () => {})\n')
    f.status('?? wip.txt\0?? src/module.ts\0?? unrelated-test.ts\0')
    const res = f.check('src/module.ts')
    expect(res.status).toBe(3)
    expect(res.stdout).toContain('OUT-OF-BRIEF')
    expect(res.stdout).toContain('unrelated-test.ts')
    expect(res.stdout).not.toContain('wip.txt')
    expect(f.fs.existsSync(`${f.root}/unrelated-test.ts`)).toBe(true)
  })

  it('does NOT flag a file that is covered by the briefed paths', () => {
    const f = postdiffFixture(); f.snapshot()
    f.write('src/module.ts', 'export const x = 1\n')
    f.write('src/module.test.ts', 'it("x", () => {})\n')
    f.status('?? src/module.ts\0?? src/module.test.ts\0')
    const res = f.check()
    expect(res.status).toBe(0)
    expect(res.stdout).not.toContain('OUT-OF-BRIEF')
    expect(res.stdout).toContain('module.ts')
  })

  it('does not flag work-in-progress that already existed before the lane call', () => {
    const f = postdiffFixture()
    f.write('pilot-scratch.md', 'notes\n'); f.status('?? pilot-scratch.md\0'); f.snapshot()
    const res = f.check()
    expect(res.status).toBe(0)
    expect(res.stdout).toContain('no changes since the before-snapshot')
  })

  it('accepts brief-paths from a file via @-prefix, one path per line', () => {
    const f = postdiffFixture(); f.snapshot()
    f.write('a.ts', 'export {}\n'); f.write('b.ts', 'export {}\n'); f.write('brief.txt', '# comment\na.ts\n')
    f.status('?? a.ts\0?? b.ts\0?? brief.txt\0?? before.txt\0')
    const res = f.check(`@${f.root}/brief.txt`)
    expect(res.status).toBe(3)
    expect(res.stdout).toContain('OUT-OF-BRIEF')
    expect(res.stdout).toContain('b.ts')
  })

  it('exits 2 with a clear error when the worktree is not a git repository', () => {
    const f = postdiffFixture(); f.failGit(new Error('git status exited 128: not a git repository'))
    const res = f.snapshot()
    expect(res.status).toBe(2)
    expect(res.stderr).toContain('git')
  })

  it('exits 2 on missing arguments and prints usage', () => {
    const res = postdiffFixture().run(['check'])
    expect(res.status).toBe(2)
    expect(res.stderr).toContain('usage:')
  })

  it('exits 2 (never an uncaught-exception crash) on a corrupt/incompatible before-snapshot', () => {
    const f = postdiffFixture(); f.write('before.txt', 'not json at all\n')
    const res = f.check()
    expect(res.status).toBe(2)
    expect(res.stderr).toContain('not a valid snapshot')
  })

  it('--help prints usage and exits 0', () => {
    const res = postdiffFixture().run(['--help'])
    expect(res.status).toBe(0)
    expect(res.stdout).toContain('wt-lane-postdiff-check')
  })

  it('flags a file the lane edits AGAIN while it was already dirty at snapshot time (content-hash lock)', () => {
    const f = postdiffFixture()
    f.write('README.md', 'pilot wip\n'); f.status(' M README.md\0'); f.snapshot()
    const before = String(f.fs.readFileSync(`${f.root}/before.txt`, 'utf8')).trim()
    expect(before).toContain('README.md'); expect(JSON.parse(before).status).toBe(' M')
    f.write('README.md', 'pilot wip PLUS a lane edit nobody asked for\n', '2222222222222222222222222222222222222222')
    const res = f.check()
    expect(res.status).toBe(3)
    expect(res.stdout).toContain('OUT-OF-BRIEF')
    expect(res.stdout).toContain('README.md')
  })

  it('POSIX-only filename lock: does not mistake a literal backslash in a filename for a directory separator', () => {
    const f = postdiffFixture(); f.snapshot()
    f.write('brief\\outside.txt', 'x\n'); f.status('?? brief\\outside.txt\0')
    const res = f.check('brief')
    expect(res.status).toBe(3)
    expect(res.stdout).toContain('OUT-OF-BRIEF')
    expect(res.stdout).toContain('brief\\outside.txt')
  })

  it('parses a rename correctly even though porcelain would otherwise be ambiguous', () => {
    const f = postdiffFixture(); f.snapshot()
    f.write('src-new-name.ts', 'export {}\n'); f.status('R  src-new-name.ts\0old-name.ts\0')
    const res = f.check()
    expect(res.status).toBe(3)
    expect(res.stdout).toContain('OUT-OF-BRIEF')
    expect(res.stdout).toContain('src-new-name.ts')
    expect(res.stdout).toContain('old-name.ts')
  })
