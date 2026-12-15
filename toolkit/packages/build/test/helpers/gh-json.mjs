import { parse } from '../../../../../plugin/bin/lib/vendor/yaml.mjs'

const FIELDS = {
  repo: ['visibility', 'nameWithOwner', 'defaultBranchRef'],
  run: ['databaseId', 'url', 'event', 'headBranch', 'headSha', 'status', 'conclusion', 'workflowDatabaseId', 'createdAt', 'displayTitle', 'jobs'],
}

// Like gh, reject unknown JSON fields and never manufacture unrequested fields.
export function projectGhJson(args, result) {
  if (!args.includes('--json') || result.status !== 0) return result
  const fields = args[args.indexOf('--json') + 1].split(',')
  const unknown = fields.find((field) => !FIELDS[args[0]]?.includes(field))
  if (unknown) return { status: 1, stdout: '', stderr: `Unknown JSON field: ${unknown}` }
  let value
  try { value = JSON.parse(result.stdout) } catch { return result }
  const project = (row) => row && typeof row === 'object'
    ? Object.fromEntries(fields.filter((field) => Object.hasOwn(row, field)).map((field) => [field, row[field]])) : row
  value = Array.isArray(value) ? value.map(project) : project(value)
  if (args.includes('--jq') && args.at(-1) === '.url') return { ...result, stdout: value.url ?? '' }
  return { ...result, stdout: JSON.stringify(value) }
}

export function dispatchable(source) {
  const workflow = typeof source === 'string' ? parse(source) : source
  const trigger = workflow.on
  const enabled = trigger === 'workflow_dispatch' || (trigger && Object.hasOwn(trigger, 'workflow_dispatch'))
  return enabled && Object.values(workflow.jobs ?? {}).some((job) => job.steps?.length)
}
