// gate-red-repair-input.ts — fail-fast validation of the workflow args, before any
// agent is spawned. Every refusal names the field and what would satisfy it.

import { LEAF_AGENT_TYPE, READONLY_AGENT_TYPE } from '@workflow-toolbox/patterns'
import type { EffortAlias, ModelAlias } from '@workflow-toolbox/runtime'
import type { BatchCommit, GateRedRepairInput, Role, RoleRouting, StopAfter } from './gate-red-repair-lib.js'
import { ROLES, STOP_AFTER } from './gate-red-repair-lib.js'

type Obj = Record<string, unknown>

const EFFORTS: readonly EffortAlias[] = ['low', 'medium', 'high', 'xhigh', 'max']

const IMPLEMENTER_OPUS = 'workflow-toolbox:wt-implementer-opus'
const IMPLEMENTER_SONNET = 'workflow-toolbox:wt-implementer-sonnet'

/** Per-role defaults, every one a type the workflow-toolbox plugin ships (a public workflow never defaults
 *  to a private type). Read-only roles run on the Read/Grep/Glob type. The fixer runs on the shipped
 *  implementer. The attribution and rerun roles need a shell, and no shipped type offers a shell without
 *  write access, so they run on the shipped leaf type, briefed to run only the commands they are given.
 *  A consumer's own types stay reachable through args.agentTypes, within ROLE_ALLOWED_TYPES. */
export const ROLE_DEFAULTS: Record<Role, RoleRouting> = {
  load: { model: 'haiku', effort: 'low', agentType: READONLY_AGENT_TYPE },
  diagnose: { model: 'sonnet', effort: 'high', agentType: READONLY_AGENT_TYPE },
  verify: { model: 'opus', effort: 'high', agentType: READONLY_AGENT_TYPE },
  attribute: { model: 'haiku', effort: 'low', agentType: LEAF_AGENT_TYPE },
  fix: { model: 'opus', effort: 'medium', agentType: IMPLEMENTER_OPUS },
  check: { model: 'opus', effort: 'high', agentType: READONLY_AGENT_TYPE },
  rerun: { model: 'haiku', effort: 'low', agentType: LEAF_AGENT_TYPE },
}

/** The only agent types a launch may route each role to: read-only roles get no shell and no write. The
 *  non-prefixed names are private types of the machine this workflow was built on, kept as opt-ins. */
export const ROLE_ALLOWED_TYPES: Record<Role, readonly string[]> = {
  load: [READONLY_AGENT_TYPE],
  diagnose: [READONLY_AGENT_TYPE, 'o-lean-reader'],
  verify: [READONLY_AGENT_TYPE, 'o-lean-reader'],
  attribute: [LEAF_AGENT_TYPE, 'lean-helper'],
  fix: [IMPLEMENTER_OPUS, IMPLEMENTER_SONNET, 'o-implementer', 's-implementer'],
  check: [READONLY_AGENT_TYPE, 'o-lean-reader'],
  rerun: [LEAF_AGENT_TYPE, 'lean-helper'],
}

function fail(field: string, want: string): never {
  throw new Error(`gate-red-repair: args.${field} — ${want}`)
}

function isObj(v: unknown): v is Obj {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function isAbsolute(p: string): boolean {
  return p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p)
}

function absPath(o: Obj, key: string): string {
  const v = o[key]
  if (typeof v !== 'string' || !isAbsolute(v)) fail(key, 'an absolute path is required')
  return v.replace(/[\\/]+$/, '')
}

function optString(o: Obj, key: string, dflt: string): string {
  const v = o[key]
  if (v === undefined) return dflt
  if (typeof v !== 'string') fail(key, 'must be a string')
  return v
}

function intIn(o: Obj, key: string, dflt: number, min: number, max: number): number {
  const v = o[key] ?? dflt
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
    fail(key, `an integer from ${min} to ${max} is required`)
  }
  return v
}

function stringArray(v: unknown, field: string): string[] {
  if (!Array.isArray(v) || v.some((s) => typeof s !== 'string')) fail(field, 'an array of strings is required')
  return v as string[]
}

function parseCommit(raw: unknown, i: number): BatchCommit {
  if (!isObj(raw)) fail(`commits[${i}]`, 'an object { sha, subject, branch, files } is required')
  const { sha, subject, branch, files } = raw
  if (typeof sha !== 'string' || !/^[0-9a-f]{7,64}$/i.test(sha)) fail(`commits[${i}].sha`, 'a hex sha is required')
  if (typeof branch !== 'string' || branch === '') fail(`commits[${i}].branch`, 'the commit\'s card branch is required')
  const changed = stringArray(files, `commits[${i}].files`)
  if (changed.length === 0) fail(`commits[${i}].files`, 'the commit\'s changed files are required (git show --name-only --format= <sha>)')
  return { sha, subject: typeof subject === 'string' ? subject : '', branch, files: changed }
}

function parseCommits(v: unknown): BatchCommit[] {
  if (!Array.isArray(v) || v.length === 0) fail('commits', 'a non-empty array of the batch\'s merged commits is required')
  return v.map(parseCommit)
}

function parseLogMap(v: unknown, field: string): Record<string, string> {
  if (v === undefined) return {}
  if (!isObj(v)) fail(field, 'an object { "<red file>": "<absolute log path>" } is required')
  const out: Record<string, string> = {}
  for (const [file, log] of Object.entries(v)) {
    if (typeof log !== 'string' || !isAbsolute(log)) fail(`${field}["${file}"]`, 'an absolute path is required')
    out[file] = log
  }
  return out
}

function roleValue(map: unknown, role: Role, field: string): string | undefined {
  if (map === undefined) return undefined
  if (!isObj(map)) fail(field, 'an object keyed by role is required')
  const v = map[role]
  if (v === undefined) return undefined
  if (typeof v !== 'string' || v === '') fail(`${field}.${role}`, 'a non-empty string is required')
  return v
}

function parseRouting(o: Obj): Record<Role, RoleRouting> {
  const out = {} as Record<Role, RoleRouting>
  for (const role of ROLES) {
    const d = ROLE_DEFAULTS[role]
    const effort = roleValue(o['effort'], role, 'effort') ?? d.effort
    if (!(EFFORTS as readonly string[]).includes(effort)) fail(`effort.${role}`, `one of ${EFFORTS.join(', ')}`)
    const agentType = roleValue(o['agentTypes'], role, 'agentTypes') ?? d.agentType
    if (!ROLE_ALLOWED_TYPES[role].includes(agentType)) fail(`agentTypes.${role}`, `one of ${ROLE_ALLOWED_TYPES[role].join(', ')}`)
    out[role] = { model: (roleValue(o['models'], role, 'models') ?? d.model) as ModelAlias, effort: effort as EffortAlias, agentType }
  }
  return out
}

function parseStopAfter(o: Obj): StopAfter {
  const v = o['stopAfter'] ?? 'verify'
  if (typeof v !== 'string' || !(STOP_AFTER as readonly string[]).includes(v)) {
    fail('stopAfter', `one of ${STOP_AFTER.join(', ')}`)
  }
  return v as StopAfter
}

type Templates = Pick<GateRedRepairInput, 'testCommand' | 'rerunCommand' | 'admitCommand' | 'qualityCommand' | 'commitNote'>

function optCommand(o: Obj, key: string): string | null {
  const v = optString(o, key, '')
  return v === '' ? null : v
}

function parseTemplates(o: Obj): Templates {
  const testCommand = optString(o, 'testCommand', 'node --test {file}')
  const rerunCommand = optString(o, 'rerunCommand', 'node --test {files}')
  if (!testCommand.includes('{file}')) fail('testCommand', 'must contain the {file} placeholder')
  if (!rerunCommand.includes('{files}')) fail('rerunCommand', 'must contain the {files} placeholder')
  return {
    testCommand, rerunCommand, admitCommand: optCommand(o, 'admitCommand'), qualityCommand: optCommand(o, 'qualityCommand'),
    commitNote: optString(o, 'commitNote', ''),
  }
}

function parseRunTag(o: Obj): string {
  const v = o['runTag']
  if (typeof v !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]{0,39}$/.test(v)) {
    fail('runTag', 'a tag unique to this run, [A-Za-z0-9-], at most 40 characters (names its worktrees and scratch branches)')
  }
  return v
}

export function parseInput(raw: unknown): GateRedRepairInput {
  if (!isObj(raw)) fail('(root)', 'an args object is required')
  return {
    repo: absPath(raw, 'repo'),
    refTree: absPath(raw, 'refTree'),
    gateLogPath: absPath(raw, 'gateLogPath'),
    gateLines: raw['gateLines'] === undefined ? null : stringArray(raw['gateLines'], 'gateLines'),
    perFileLogs: parseLogMap(raw['perFileLogs'], 'perFileLogs'),
    baseLogs: parseLogMap(raw['baseLogs'], 'baseLogs'),
    commits: parseCommits(raw['commits']),
    worktreeRoot: absPath(raw, 'worktreeRoot'),
    reportDir: absPath(raw, 'reportDir'),
    runTag: parseRunTag(raw),
    ...parseTemplates(raw),
    maxFiles: intIn(raw, 'maxFiles', 50, 1, 400),
    fileOffset: intIn(raw, 'fileOffset', 0, 0, 100000),
    maxCauses: intIn(raw, 'maxCauses', 50, 1, 400),
    maxIterations: intIn(raw, 'maxIterations', 2, 1, 3),
    stopAfter: parseStopAfter(raw),
    routing: parseRouting(raw),
  }
}
