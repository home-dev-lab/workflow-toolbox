import { randomUUID } from 'node:crypto'
import { parse } from './vendor/yaml.mjs'

export const dispatchToken = () => `wt-${randomUUID()}`
export const RUN_FIELDS = 'databaseId,status,conclusion,event,headBranch,headSha,workflowDatabaseId,displayTitle,createdAt,url'
const positiveId = (value) => Number.isSafeInteger(value) && value > 0

export function checkedRunList(value) {
  if (!Array.isArray(value) || value.some((row) => !validRow(row))) throw new Error('invalid gh run list identity; retry gh run list with all requested identity fields')
  return value
}

function validRow(row) {
  return row && positiveId(row.databaseId) && positiveId(row.workflowDatabaseId)
    && validTextFields(row) && validConclusion(row)
}

const validConclusion = (row) => Object.hasOwn(row, 'conclusion') && (row.conclusion === null || typeof row.conclusion === 'string')

function validTextFields(row) {
  const nonempty = ['event', 'headBranch', 'status', 'createdAt', 'url', 'headSha']
  return nonempty.every((key) => typeof row[key] === 'string' && row[key].length > 0)
    && typeof row.displayTitle === 'string' && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(row.headSha)
}

export function checkedRunView(value, id) {
  if (!positiveId(value?.databaseId) || value.databaseId !== id) throw new Error(`run id mismatch: expected ${id}, received ${value?.databaseId}`)
  return value
}

export function assertDispatchCorrelation(source) {
  const workflow = parse(source)
  if (!workflow?.on?.workflow_dispatch?.inputs?.wt_dispatch_id || workflow['run-name']?.trim() !== '${{ inputs.wt_dispatch_id }}') {
    throw new Error('workflow must declare workflow_dispatch.inputs.wt_dispatch_id and run-name: ${{ inputs.wt_dispatch_id }}; add both and retry')
  }
}
