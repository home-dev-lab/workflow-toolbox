import { createHash } from 'node:crypto'
import { expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { parse } from 'yaml'
import { RELEASED_EDITS } from './released-edits-fixture.js'
// @ts-expect-error shared release-policy module
import { releasedBlockIssue, releasedEditIssue, releasedByteBlocks } from '../../../test-support/changelog-policy.mjs'

const committedChangelog = readFileSync(new URL('../../../../plugin/CHANGELOG.md', import.meta.url), 'utf8')
for (const [version, edit] of RELEASED_EDITS) {
  it(`keeps the reasoned exception for [${version}] pinned to an existing current block`, () => {
    expect(releasedEditIssue(version, edit, releasedByteBlocks(Buffer.from(committedChangelog)))).toBeNull()
  })
}
const releasedHeadings = (markdown: string) => [...markdown.matchAll(/^## \[(\d+\.\d+\.\d+)\]/gm)].map(match => match[1]!)
it('finds released headings in the committed changelog', () => {
  expect(releasedHeadings(committedChangelog).length).toBeGreaterThan(5)
})
it('names the declared version as the most recent released heading', () => {
  const manifest = JSON.parse(readFileSync(new URL('../../../../plugin/.claude-plugin/plugin.json', import.meta.url), 'utf8'))
  expect(releasedHeadings(committedChangelog)[0]).toBe(manifest.version)
})
it('finds a byte block for every literal released heading', () => {
  const markdown = '# Changes\n\n## [Unreleased]\n- Pending\n\n## [2.0.0]\n- café\n\n## [1.0.0]\n- First\n'
  expect(releasedByteBlocks(Buffer.from(markdown)).map(({ version }: { version: string }) => version)).toEqual(['2.0.0', '1.0.0'])
})
it('requires the release-tag fetch before every build or suite consumer', () => {
  const workflow = parse(readFileSync(new URL('../../../../.github/workflows/cross-os.yml', import.meta.url), 'utf8')) as {
    jobs: { matrix: { steps: Array<{ name?: string; shell?: string; if?: string; uses?: string; run?: string; 'continue-on-error'?: unknown }> } }
  }
  const steps = workflow.jobs.matrix.steps
  const matches = steps.filter(step => step.name === 'Fetch release tags for changelog policy')
  expect(matches).toHaveLength(1)
  const step = matches[0]!
  expect(step.shell).toBe('bash')
  expect(step.if).toBeUndefined()
  expect(step['continue-on-error']).toBeUndefined()
  expect(steps.indexOf(step)).toBeGreaterThan(steps.findIndex(entry => entry.uses?.startsWith('actions/checkout@')))
  const consumers = steps.filter(entry => /pnpm (?:build:dist|test:shard)/.test(entry.run ?? ''))
  expect(consumers.length).toBeGreaterThan(0)
  for (const consumer of consumers) expect(steps.indexOf(step)).toBeLessThan(steps.indexOf(consumer))
})

const original = '# Changelog\n\n## [Unreleased]\n\n- New entry.\n\n## [1.2.3]\n\n- Original café.  \n\n'
const current = original.replace('Original café', 'Corrected café')
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
function fixture(archive = original) {
  const block = releasedByteBlocks(Buffer.from(current))[0]!
  const edits = new Map([['1.2.3', {
    tagSha256: hash(releasedByteBlocks(Buffer.from(original))[0]!.bytes), currentSha256: hash(block.bytes), reason: 'Correct fixture wording.',
  }]])
  const git = (args: string[], root: string) => {
    expect(args).toEqual(['show', 'refs/tags/workflow-toolbox--v1.2.3:plugin/CHANGELOG.md'])
    expect(root).toBe('/fixture')
    return { status: 0, stdout: Buffer.from(archive) }
  }
  return { block, edits, git }
}

it('accepts an unchanged release without an exception', () => {
  const f = fixture()
  expect(releasedBlockIssue('/fixture', releasedByteBlocks(Buffer.from(original))[0], new Map(), f.git)).toBeNull()
})
it('rejects an entry moved from Unreleased into an unallowlisted release', () => {
  const f = fixture(), moved = original.replace('- New entry.\n\n', '').replace('- Original', '- New entry.\n- Original')
  expect(releasedBlockIssue('/fixture', releasedByteBlocks(Buffer.from(moved))[0], new Map(), f.git))
    .toBe('Released changelog block [1.2.3] differs from workflow-toolbox--v1.2.3')
})
it('accepts only the exact pinned correction', () => {
  const f = fixture()
  expect(releasedBlockIssue('/fixture', f.block, f.edits, f.git)).toBeNull()
})
it('rejects further drift of an allowlisted block', () => {
  const f = fixture(); f.block.bytes = Buffer.concat([f.block.bytes, Buffer.from('\n')])
  expect(releasedBlockIssue('/fixture', f.block, f.edits, f.git)).toBe('Exception [1.2.3] does not match the current block digest')
})
it('rejects a changed tag even when the current pin still matches', () => {
  const f = fixture(original.replace('Original café', 'Another release'))
  expect(releasedBlockIssue('/fixture', f.block, f.edits, f.git)).toBe('Exception [1.2.3] does not match the tag block digest')
})
it('rejects an exception after the drift is reverted even if its current pin is updated', () => {
  const f = fixture(), block = releasedByteBlocks(Buffer.from(original))[0]!
  f.edits.get('1.2.3')!.currentSha256 = hash(block.bytes)
  expect(releasedBlockIssue('/fixture', block, f.edits, f.git)).toBe('Unused exception [1.2.3]: current block equals its release tag')
})
it.each([['removed', 0], ['duplicated', 2]] as const)('rejects an exception whose version is %s', (_label, count) => {
  const f = fixture()
  expect(releasedEditIssue('1.2.3', f.edits.get('1.2.3'), Array(count).fill(f.block)))
    .toBe('Unused exception [1.2.3]: expected exactly one current block')
})
it('rejects a stale current pin without needing the tag', () => {
  const f = fixture(); f.block.bytes = Buffer.concat([f.block.bytes, Buffer.from('another edit\n')])
  expect(releasedEditIssue('1.2.3', f.edits.get('1.2.3'), [f.block])).toBe('Exception [1.2.3] does not match the current block digest')
})
it('requires a nonempty reason', () => {
  const f = fixture(); f.edits.get('1.2.3')!.reason = ' \n'
  expect(releasedEditIssue('1.2.3', f.edits.get('1.2.3'), [f.block])).toBe('Exception [1.2.3] requires a reason')
})
it.each([['missing', '## [9.9.9]\n'], ['duplicated', '## [1.2.3]\n## [1.2.3]\n']])('rejects a %s block in the tag', (_label, archive) => {
  const f = fixture(archive)
  expect(releasedBlockIssue('/fixture', f.block, f.edits, f.git)).toBe('workflow-toolbox--v1.2.3 must contain exactly one [1.2.3] block')
})
it('reports an unreadable tag instead of treating it as matching', () => {
  const f = fixture()
  expect(releasedBlockIssue('/fixture', f.block, f.edits, (args: string[], root: string) => {
    f.git(args, root); return { status: 7, stdout: Buffer.alloc(0) }
  })).toBe('Cannot read workflow-toolbox--v1.2.3:plugin/CHANGELOG.md')
})
