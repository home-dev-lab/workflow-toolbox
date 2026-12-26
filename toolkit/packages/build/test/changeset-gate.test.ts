import { describe, it, expect } from 'vitest'
import { trackedPackages, changesetPackages, packagesNeedingChangeset, changelogRecordsVersion, type PackageMeta, type PackageChangeStatus } from './changeset-provenance.js'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = fileURLToPath(new URL('../../../..', import.meta.url))
const config = join(repo, 'toolkit/.changeset/config.json')
const ignored = () => (JSON.parse(readFileSync(config, 'utf8')) as { ignore: string[] }).ignore
function workspaceDirectories() {
  const yaml = readFileSync(join(repo, 'toolkit/pnpm-workspace.yaml'), 'utf8')
  const block = yaml.match(/^packages:\s*\n((?:[ \t]+-[ \t]+.*\n?)+)/m)?.[1] ?? ''
  return [...block.matchAll(/-[ \t]+'?([^'\n]+?)'?[ \t]*$/gm)].flatMap(match => {
    const glob = match[1]!.trim()
    if (!glob.endsWith('/*')) return [join('toolkit', glob)]
    const base = join('toolkit', glob.slice(0, -2))
    return readdirSync(join(repo, base), { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => join(base, entry.name))
  })
}
function manifests() {
  return workspaceDirectories().filter(dir => existsSync(join(repo, dir, 'package.json'))).map(dir => {
    const pkg = JSON.parse(readFileSync(join(repo, dir, 'package.json'), 'utf8')) as { name: string; version: string; private?: boolean }
    return { ...pkg, dir, private: pkg.private === true, hasChangelog: existsSync(join(repo, dir, 'CHANGELOG.md')), ignored: ignored().includes(pkg.name) }
  })
}
it('the committed changeset configuration and package population are intact', () => {
  expect(existsSync(config)).toBe(true)
  expect(trackedPackages(manifests()).length).toBeGreaterThanOrEqual(5)
})
it('every ignored entry names an existing workspace package', () => {
  const names = new Set(manifests().map(pkg => pkg.name))
  expect(ignored().filter(name => !names.has(name))).toEqual([])
})
it('every published version is recorded in its changelog or a pending changeset', () => {
  const directory = join(repo, 'toolkit/.changeset')
  const bumped = new Set(readdirSync(directory).filter(name => name.endsWith('.md') && name !== 'README.md')
    .flatMap(name => changesetPackages(readFileSync(join(directory, name), 'utf8'))))
  const tracked = new Set(trackedPackages(manifests()))
  const skew = manifests().filter(pkg => tracked.has(pkg.name) && !bumped.has(pkg.name)
    && !changelogRecordsVersion(readFileSync(join(repo, pkg.dir, 'CHANGELOG.md'), 'utf8'), pkg.version))
  expect(skew.map(pkg => `${pkg.name}@${pkg.version}`)).toEqual([])
})

describe('changeset-provenance — trackedPackages', () => {
  const metas: PackageMeta[] = [
    { name: '@wt/pub', private: false, hasChangelog: true, ignored: false },
    { name: '@wt/priv', private: true, hasChangelog: true, ignored: false },
    { name: '@wt/ignored', private: false, hasChangelog: true, ignored: true },
    { name: '@wt/no-changelog', private: false, hasChangelog: false, ignored: false },
  ]
  it('keeps only public, non-ignored, changelog-tracked packages', () => {
    expect(trackedPackages(metas)).toEqual(['@wt/pub'])
  })
  it('a public package without a CHANGELOG is not yet tracked (opt-in by adding one)', () => {
    expect(trackedPackages([metas[3]!])).toEqual([])
  })
})

describe('changeset-provenance — changesetPackages', () => {
  it('parses a single quoted bump line', () => {
    const md = "---\n'@workflow-toolbox/build': minor\n---\n\nDescription."
    expect(changesetPackages(md)).toEqual(['@workflow-toolbox/build'])
  })
  it('parses multiple lines with mixed quoting', () => {
    const md = `---\n'@workflow-toolbox/build': minor\n"@workflow-toolbox/runtime": patch\n@workflow-toolbox/std: major\n---\nx`
    expect(changesetPackages(md)).toEqual(['@workflow-toolbox/build', '@workflow-toolbox/runtime', '@workflow-toolbox/std'])
  })
  it('returns [] for a file with no frontmatter (README) or an invalid bump', () => {
    expect(changesetPackages('# Changesets\n\nSome prose.')).toEqual([])
    expect(changesetPackages("---\n'@wt/x': wobble\n---\n")).toEqual([])
  })
})

describe('changeset-provenance — packagesNeedingChangeset (the verdict)', () => {
  const statuses: PackageChangeStatus[] = [
    { name: 'changed-no-changeset', srcChanged: true, hasPendingChangeset: false },
    { name: 'changed-with-changeset', srcChanged: true, hasPendingChangeset: true },
    { name: 'unchanged', srcChanged: false, hasPendingChangeset: false },
  ]
  it('flags exactly a changed source with no changeset (the skew class)', () => {
    expect(packagesNeedingChangeset(statuses)).toEqual(['changed-no-changeset'])
  })
  it('is empty when every changed package carries a changeset', () => {
    expect(packagesNeedingChangeset(statuses.filter(s => s.name !== 'changed-no-changeset'))).toEqual([])
  })
})

describe('changeset-provenance — changelogRecordsVersion', () => {
  it('matches Keep-a-Changelog and changesets heading styles', () => {
    expect(changelogRecordsVersion('## [0.3.1] - 2026-07-21\n', '0.3.1')).toBe(true)
    expect(changelogRecordsVersion('## 0.4.0\n\n### Minor Changes\n', '0.4.0')).toBe(true)
  })
  it('does not match a version that is only a prefix of a heading', () => {
    expect(changelogRecordsVersion('## [0.3.10] - x\n', '0.3.1')).toBe(false)
    expect(changelogRecordsVersion('a 0.3.1 mention mid-line\n', '0.3.1')).toBe(false)
  })
})
