// Integration: a retained descriptor must identify the renamed inode after its path is replaced by a symlink.
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { moduleSandbox } from './helpers/entry-module-sandbox.js'

it.skipIf(process.platform === 'win32')('writes the carried tail through the inode it created, never through the path', () => {
  const root = fs.mkdtempSync(join(tmpdir(), 'session-descriptor-'))
  const a = "export OPENAI_CODEX_SESSION_ID='abc-123'\n"
  const b = "export CODEX_COMPANION_SESSION_ID='abc-123'\n"
  const file = join(root, 'hook.sh'), sentinel = join(root, 'sentinel.txt'), tmp = join(root, 'rewrite.tmp')
  fs.writeFileSync(file, a.repeat(3)); fs.writeFileSync(sentinel, 'sentinel')
  const subject = moduleSandbox(fileURLToPath(new URL('../../../../plugin/bin/lib/host/session-env-dedup.mjs', import.meta.url)), {
    modules: { 'node:fs': fs, 'node:os': {}, 'node:crypto': {} }, process: {}, clock: () => 1_900_000_000_000,
  }) as { dedupFile: (file: string, tmp: string, hooks: object) => boolean }
  const writer = fs.openSync(file, 'a')
  let retained = -1
  try {
    expect(subject.dedupFile(file, tmp, { platform: 'linux', afterRename: () => {
      fs.writeSync(writer, b)
      retained = fs.openSync(file, 'r')
      fs.rmSync(file); fs.symlinkSync(sentinel, file)
    } })).toBe(true)
    expect(fs.readFileSync(sentinel, 'utf8')).toBe('sentinel')
    expect(fs.readFileSync(retained, 'utf8')).toBe(a + b)
  } finally {
    fs.closeSync(writer)
    if (retained >= 0) fs.closeSync(retained)
    fs.rmSync(root, { recursive: true, force: true })
  }
})
