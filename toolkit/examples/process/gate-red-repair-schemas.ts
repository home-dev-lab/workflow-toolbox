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
    refTreeHead: { type: 'string', maxLength: 300 },
    couldNotVerify: COULD_NOT_VERIFY,
  },
  required: ['lines', 'refTreeHead', 'couldNotVerify'],
  additionalProperties: false,
} as const satisfies JsonSchema
export type LoadResult = FromSchema<typeof LOAD_SCHEMA>

const IMPORT_EDGE = {
  type: 'object',
  properties: {
    importer: { type: 'string', maxLength: 512 },
    line: { type: 'integer', minimum: 0 },
    specifier: { type: 'string', maxLength: 512 },
  },
  required: ['importer', 'line', 'specifier'],
  additionalProperties: false,
} as const

const CAUSE_PART = {
  type: 'object',
  properties: {
    failures: { type: 'array', maxItems: 50, items: { type: 'string', maxLength: 300 } },
    causeModule: { type: 'string', maxLength: 512 },
    causeLine: { type: 'integer', minimum: 0 },
    summary: { type: 'string', maxLength: 800 },
    importChain: { type: 'array', maxItems: 12, items: IMPORT_EDGE },
    attributionEvidence: { type: 'string', maxLength: 800 },
  },
  required: ['failures', 'causeModule', 'causeLine', 'summary', 'importChain', 'attributionEvidence'],
  additionalProperties: false,
} as const

export const DIAGNOSE_SCHEMA = {
  type: 'object',
  properties: {
    outcome: { type: 'string', enum: ['diagnosed', 'file-level-error', 'could-not-diagnose'] },
    failingTests: { type: 'array', maxItems: 50, items: { type: 'string', maxLength: 300 } },
    newFailures: { type: 'array', maxItems: 50, items: { type: 'string', maxLength: 300 } },
    causes: { type: 'array', maxItems: 3, items: CAUSE_PART },
    couldNotVerify: COULD_NOT_VERIFY,
  },
  required: ['outcome', 'failingTests', 'newFailures', 'causes', 'couldNotVerify'],
  additionalProperties: false,
} as const satisfies JsonSchema
export type DiagnoseResult = FromSchema<typeof DIAGNOSE_SCHEMA>

/** The attribution agent relays what the git script printed, verbatim; code reads only its marker lines. */
export const ATTRIBUTE_SCHEMA = {
  type: 'object',
  properties: {
    output: { type: 'string', maxLength: 200000 },
    couldNotVerify: COULD_NOT_VERIFY,
  },
  required: ['output', 'couldNotVerify'],
  additionalProperties: false,
} as const satisfies JsonSchema
export type AttributeResult = FromSchema<typeof ATTRIBUTE_SCHEMA>

export const FIX_SCHEMA = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['fixed', 'not-fixed', 'blocked'] },
    worktree: { type: 'string', maxLength: 512 },
    scratchBranch: { type: 'string', maxLength: 200 },
    tipSha: { type: 'string', maxLength: 64 },
    commitSha: { type: 'string', maxLength: 64 },
    patchFile: { type: 'string', maxLength: 512 },
    signatureFile: { type: 'string', maxLength: 512 },
    admissionRefused: { type: 'boolean' },
    redLogFiles: { type: 'array', maxItems: 40, items: { type: 'string', maxLength: 512 } },
    greenLogFiles: { type: 'array', maxItems: 40, items: { type: 'string', maxLength: 512 } },
    qualityExit: { type: ['integer', 'null'] },
    testFirst: { type: 'boolean' },
    note: { type: 'string', maxLength: 1500 },
    couldNotVerify: COULD_NOT_VERIFY,
  },
  required: [
    'status', 'worktree', 'scratchBranch', 'tipSha', 'commitSha', 'patchFile', 'signatureFile',
    'admissionRefused', 'redLogFiles', 'greenLogFiles', 'qualityExit', 'testFirst', 'note', 'couldNotVerify',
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

const LANDED_ROW = {
  type: 'object',
  properties: {
    branch: { type: 'string', maxLength: 200 },
    commit: { type: 'string', maxLength: 64 },
    landed: { type: 'boolean' },
    output: { type: 'string', maxLength: 600 },
  },
  required: ['branch', 'commit', 'landed', 'output'],
  additionalProperties: false,
} as const

export const RERUN_SCHEMA = {
  type: 'object',
  properties: {
    landed: { type: 'array', maxItems: 100, items: LANDED_ROW },
    admitted: { type: 'boolean' },
    admitOutput: { type: 'string', maxLength: 1000 },
    mergeWorktree: { type: 'string', maxLength: 512 },
    merged: { type: 'array', maxItems: 100, items: { type: 'string', maxLength: 64 } },
    mergeOk: { type: 'boolean' },
    mergeOutput: { type: 'string', maxLength: 2000 },
    mergedHead: { type: 'string', maxLength: 64 },
    ran: { type: 'boolean' },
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
    worktreeRemoved: { type: 'boolean' },
    couldNotVerify: COULD_NOT_VERIFY,
  },
  required: [
    'landed', 'admitted', 'admitOutput', 'mergeWorktree', 'merged', 'mergeOk', 'mergeOutput', 'mergedHead',
    'ran', 'exitCode', 'perFile', 'logFile', 'worktreeRemoved', 'couldNotVerify',
  ],
  additionalProperties: false,
} as const satisfies JsonSchema
export type RerunResult = FromSchema<typeof RERUN_SCHEMA>
