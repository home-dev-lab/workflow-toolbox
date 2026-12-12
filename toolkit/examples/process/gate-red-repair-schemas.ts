// gate-red-repair-schemas.ts — one JSON Schema per agent result the orchestrator
// reads a field off (composition rule 2). Every schema carries a required
// `couldNotVerify` field: a named out beats a gap filled by inference.

import type { JsonSchema } from '@workflow-toolbox/runtime'
import type { FromSchema } from 'json-schema-to-ts'

const COULD_NOT_VERIFY = { type: 'string', maxLength: 1200 } as const

export const LOAD_SCHEMA = {
  type: 'object',
  properties: {
    lines: { type: 'array', maxItems: 5000, items: { type: 'string', maxLength: 2000 } },
    couldNotVerify: COULD_NOT_VERIFY,
  },
  required: ['lines', 'couldNotVerify'],
  additionalProperties: false,
} as const satisfies JsonSchema
export type LoadResult = FromSchema<typeof LOAD_SCHEMA>

export const DIAGNOSE_SCHEMA = {
  type: 'object',
  properties: {
    outcome: { type: 'string', enum: ['diagnosed', 'file-level-error', 'could-not-diagnose'] },
    failingTests: { type: 'array', maxItems: 50, items: { type: 'string', maxLength: 300 } },
    causeFile: { type: 'string', maxLength: 512 },
    causeLine: { type: 'integer', minimum: 0 },
    causeSummary: { type: 'string', maxLength: 800 },
    originatingCommit: { type: 'string', maxLength: 64 },
    attributionEvidence: { type: 'string', maxLength: 800 },
    couldNotVerify: COULD_NOT_VERIFY,
  },
  required: [
    'outcome', 'failingTests', 'causeFile', 'causeLine', 'causeSummary',
    'originatingCommit', 'attributionEvidence', 'couldNotVerify',
  ],
  additionalProperties: false,
} as const satisfies JsonSchema
export type DiagnoseResult = FromSchema<typeof DIAGNOSE_SCHEMA>

export const FIX_SCHEMA = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['fixed', 'not-fixed', 'blocked'] },
    worktree: { type: 'string', maxLength: 512 },
    branchHead: { type: 'string', maxLength: 64 },
    commitSha: { type: 'string', maxLength: 64 },
    patchFile: { type: 'string', maxLength: 512 },
    redLogFiles: { type: 'array', maxItems: 40, items: { type: 'string', maxLength: 512 } },
    greenLogFiles: { type: 'array', maxItems: 40, items: { type: 'string', maxLength: 512 } },
    qualityExit: { type: 'integer' },
    testFirst: { type: 'boolean' },
    note: { type: 'string', maxLength: 1500 },
    couldNotVerify: COULD_NOT_VERIFY,
  },
  required: [
    'status', 'worktree', 'branchHead', 'commitSha', 'patchFile', 'redLogFiles',
    'greenLogFiles', 'qualityExit', 'testFirst', 'note', 'couldNotVerify',
  ],
  additionalProperties: false,
} as const satisfies JsonSchema
export type FixResult = FromSchema<typeof FIX_SCHEMA>

export const CHECK_SCHEMA = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['accept', 'reject', 'could-not-verify'] },
    perFile: {
      type: 'array',
      maxItems: 40,
      items: {
        type: 'object',
        properties: {
          file: { type: 'string', maxLength: 512 },
          addressed: { type: 'boolean' },
          evidence: { type: 'string', maxLength: 600 },
        },
        required: ['file', 'addressed', 'evidence'],
        additionalProperties: false,
      },
    },
    failureSummary: { type: 'string', maxLength: 1500 },
    couldNotVerify: COULD_NOT_VERIFY,
  },
  required: ['verdict', 'perFile', 'failureSummary', 'couldNotVerify'],
  additionalProperties: false,
} as const satisfies JsonSchema
export type CheckResult = FromSchema<typeof CHECK_SCHEMA>

export const RERUN_SCHEMA = {
  type: 'object',
  properties: {
    ran: { type: 'boolean' },
    mergeWorktree: { type: 'string', maxLength: 512 },
    mergedHead: { type: 'string', maxLength: 64 },
    mergeOutput: { type: 'string', maxLength: 2000 },
    exitCode: { type: 'integer' },
    perFile: {
      type: 'array',
      maxItems: 500,
      items: {
        type: 'object',
        properties: { file: { type: 'string', maxLength: 512 }, green: { type: 'boolean' } },
        required: ['file', 'green'],
        additionalProperties: false,
      },
    },
    logFile: { type: 'string', maxLength: 512 },
    couldNotVerify: COULD_NOT_VERIFY,
  },
  required: ['ran', 'mergeWorktree', 'mergedHead', 'mergeOutput', 'exitCode', 'perFile', 'logFile', 'couldNotVerify'],
  additionalProperties: false,
} as const satisfies JsonSchema
export type RerunResult = FromSchema<typeof RERUN_SCHEMA>
