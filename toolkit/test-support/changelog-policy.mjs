import { createHash } from 'node:crypto'

export function releasedByteBlocks(bytes) {
  const headings = [...bytes.toString('latin1').matchAll(/^## [^\r\n]*/gm)]
  return headings.flatMap((heading, index) => {
    const version = heading[0].match(/^## \[(\d+\.\d+\.\d+)\](?:[ \t]|$)/)?.[1]
    if (!version) return []
    return [{ version, bytes: bytes.subarray(heading.index, headings[index + 1]?.index ?? bytes.length) }]
  })
}
export function blockSha256(bytes) { return createHash('sha256').update(bytes).digest('hex') }

export function releasedEditIssue(version, edit, blocks) {
  const matching = blocks.filter((block) => block.version === version)
  if (matching.length !== 1) return `Unused exception [${version}]: expected exactly one current block`
  if (!edit.reason.trim()) return `Exception [${version}] requires a reason`
  if (blockSha256(matching[0].bytes) !== edit.currentSha256) return `Exception [${version}] does not match the current block digest`
  return null
}

export function releasedBlockIssue(root, block, edits, git) {
  const { version, bytes } = block
  const tag = `workflow-toolbox--v${version}`
  const archived = git(['show', `refs/tags/${tag}:plugin/CHANGELOG.md`], root)
  if (archived.error || archived.status !== 0) return `Cannot read ${tag}:plugin/CHANGELOG.md`
  const matching = releasedByteBlocks(archived.stdout).filter((entry) => entry.version === version)
  if (matching.length !== 1) return `${tag} must contain exactly one [${version}] block`
  const original = matching[0].bytes, edit = edits.get(version)
  if (!edit) return bytes.equals(original) ? null : `Released changelog block [${version}] differs from ${tag}`
  if (bytes.equals(original)) return `Unused exception [${version}]: current block equals its release tag`
  const currentIssue = releasedEditIssue(version, edit, [block])
  if (currentIssue) return currentIssue
  if (blockSha256(original) !== edit.tagSha256) return `Exception [${version}] does not match the tag block digest`
  return null
}
