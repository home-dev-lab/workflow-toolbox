import { describe, expect, it } from 'vitest'
import { changesetPackages } from './changeset-provenance.js'
import { changelogFixture } from './helpers/changelog-cli-fixture.js'

describe('changelog skill entry', () => {
  it('writes one Unreleased entry and a changeset for published source', () => {
    const f = changelogFixture()
    const args = ['--summary', 'Add deterministic release records', '--section', 'Added', '--paths', 'plugin/bin/new.mjs,toolkit/packages/public/src/index.ts']
    expect(f.run(...args).status).toBe(0)
    expect(f.run(...args).status).toBe(0)
    const changelog = f.files.get('plugin/CHANGELOG.md')!
    expect(changelog.match(/- Add deterministic release records/g)).toHaveLength(1)
    expect(changelog).toMatch(/## \[Unreleased\][\s\S]*### Added\n\n- Add deterministic release records/)
    const changesets = [...f.files.keys()].filter(file => file.startsWith('toolkit/.changeset/') && file.endsWith('.md'))
    expect(changesets).toHaveLength(1)
    expect(changesetPackages(f.files.get('toolkit/.changeset/changelog-add-deterministic-release-records-wt-public.md')!)).toEqual(['@wt/public'])
    expect(f.calls.filter(call => Array.isArray(call) && call[0] === 'write').map(call => (call as string[])[1])).toEqual([
      'plugin/CHANGELOG.md', 'toolkit/.changeset/changelog-add-deterministic-release-records-wt-public.md', 'plugin/CHANGELOG.md',
    ])
    expect(f.git.calls).toEqual([])
  })

  it('does not create a changeset for private source', () => {
    const f = changelogFixture()
    expect(f.run('--summary', 'Fix private implementation', '--section', 'Fixed', '--paths', 'toolkit/packages/private/src/index.ts').status).toBe(0)
    expect([...f.files.keys()].filter(file => file.startsWith('toolkit/.changeset/') && file.endsWith('.md'))).toEqual([])
  })

  it('refuses version headings on a branch with the version-bump rule wording', () => {
    const f = changelogFixture()
    const result = f.run('--summary', 'Add a release', '--section', 'Added', '--version', '1.2.3')
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('versions are bumped on main only')
    expect(f.git.calls).toEqual([{ args: ['rev-parse', '--abbrev-ref', 'HEAD'], options: { encoding: 'utf8' } }])
    expect(f.calls).toEqual([])
  })

  it('strips and reports a private tracker id', () => {
    const f = changelogFixture()
    const id = `18${'5'.repeat(17)}`
    const result = f.run('--summary', `Fix ${id} release records`, '--section', 'Fixed', '--paths', 'plugin/bin/new.mjs')
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('stripped private tracker id')
    expect(result.stdout).not.toContain(id)
    expect(f.files.get('plugin/CHANGELOG.md')).toContain('- Fix release records')
  })
})
