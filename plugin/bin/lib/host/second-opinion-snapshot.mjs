import { appendFileSync, readFileSync } from 'node:fs'
import { absoluteSnapshotSpelling, createBoundedAdmissionSnapshot } from './admission-snapshot.mjs'
import { renderSecondOpinionRequest } from '../second-opinion-prompt.mjs'
import { snapshotRequestPathRefusal } from './second-opinion-request-paths.mjs'

export async function withSecondOpinionSnapshot(options, run) {
  // Read the caller's request once, before copying or admitting anything.
  const bytes = readFileSync(options.request)
  const snapshot = await createBoundedAdmissionSnapshot(options.repo, [absoluteSnapshotSpelling(options.repoSpelling)], {
    ...options.snapshotOptions,
    signal: options.signal,
    onProgress: (message) => {
      if (options.out) appendFileSync(options.out, `${message}\n`)
      options.snapshotOptions?.onProgress?.(message)
    },
  })
  try {
    if (snapshot.fileCount === 0) throw new Error('SNAPSHOT_EMPTY: snapshot contains zero files. --repo must be a Git work tree with tracked files; run git add -- <path> for the review inputs and re-run.')
    const refusal = snapshotRequestPathRefusal(snapshot, bytes.toString('utf8'), process.env.HOME ?? '')
    if (refusal) throw new Error(refusal)
    const requestText = renderSecondOpinionRequest(snapshot.repo, snapshot.rewrite(bytes.toString('utf8')), options.route)
    const request = snapshot.writeRequest(requestText)
    snapshot.freeze()
    return await run({ ...options, snapshot, originalRepo: snapshot.originalRepo, repo: snapshot.repo, request, requestText, requestRendered: true })
  } finally {
    snapshot.dispose()
  }
}
