import * as crypto from 'node:crypto'
import * as path from 'node:path'
import { expect } from 'vitest'
import { inProcessCli } from './in-process-cli.mjs'

export function gateEvidenceUnit(record: unknown) {
  const reads: string[] = []
  const fs = {
    realpathSync: (root: string) => { expect(root).toBe('/selected'); return '/canonical' },
    readFileSync(file: string, encoding: string) {
      expect(file).toBe(path.join('/journal', 'wt-gate-records', '6c69c3ef98b8bd1cbf0790d29204da5906e8f4d9d24148e319183c007cb892a6', 'test.json'))
      expect(encoding).toBe('utf8')
      reads.push(file)
      if (record === null) throw new Error('missing record')
      return JSON.stringify(record)
    },
  }
  const module = inProcessCli(new URL('../../../../../plugin/bin/lib/gate-evidence.mjs', import.meta.url), {
    modules: {
      'node:crypto': crypto,
      'node:child_process': { execFileSync() { throw new Error('unexpected process') } },
      'node:fs': fs, 'node:path': path,
      './guard-journal-read.mjs': { defaultGuardJournalDir: () => '/journal' },
    },
  })
  return { problems: module.exports.requiredGateProblems!, reads }
}
