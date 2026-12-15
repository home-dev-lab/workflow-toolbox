// Integration: proves real sparse-file final-byte reads work beyond the maximum whole-string size.
import { closeSync, mkdtempSync, openSync, rmSync, truncateSync, writeFileSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
// @ts-expect-error TS7016 -- shipped JavaScript outside the TS project
import { lineBoundary } from '../../../../plugin/bin/lib/host/watch-skip-journal.mjs'

// NTFS allocates the whole extension unless explicitly marked sparse.
it.skipIf(process.platform === 'win32')('decides the line boundary from the last byte only, without reading the whole file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'watch-skips-sparse-'))
  try {
    const path = join(dir, 'wake.jsonl')
    const size = 3 * 2 ** 30
    writeFileSync(path, '')
    truncateSync(path, size)
    expect(lineBoundary(path)).toBe('\n')
    const fd = openSync(path, 'r+')
    try { writeSync(fd, '\n', size - 1) } finally { closeSync(fd) }
    expect(lineBoundary(path)).toBe('')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
