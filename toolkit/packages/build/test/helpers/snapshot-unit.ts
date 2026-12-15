import path from 'node:path'
import { fileURLToPath } from 'node:url'
// @ts-expect-error shared runtime source-function adapter
import { sourceFunctions } from '../../../../test-support/source-functions.mjs'

export function snapshotTextFixture(supplied?: string) {
  const repo = '/source/repo', alias = '/source/repo-alias', target = '/private/snapshot/repo'
  const functions = sourceFunctions(fileURLToPath(new URL('../../../../../plugin/bin/lib/host/admission-snapshot.mjs', import.meta.url)), [
    'inside', 'existingExtendedPath', 'pathToken', 'enclosingQuote', 'assertNoLiveRepositoryPath', 'rewriteSnapshotText',
  ], {
    path: path.posix,
    AdmissionSnapshotError: class AdmissionSnapshotError extends Error {},
    realpathSync: { native: (candidate: string) => { throw Object.assign(new Error(candidate), { code: 'ENOENT' }) } },
  }, supplied)
  return {
    repo, alias,
    snapshot: { repo: target, rewrite: (text: string) => functions.rewriteSnapshotText(text, [alias, repo], target, repo) as string },
  }
}
