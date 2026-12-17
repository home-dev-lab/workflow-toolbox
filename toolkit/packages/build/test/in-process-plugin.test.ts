import { afterEach, expect, it } from 'vitest'
import { fileURLToPath } from 'node:url'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { files } from '../../../test-support/virtual-file-operations.mjs'
// @ts-expect-error test-only module loader
import { fixedDate, importPlugin, runPlugin } from '../../../test-support/in-process-plugin.mjs'

const root = '/virtual/contract'
afterEach(() => files.rmSync(root, { recursive: true, force: true }))

it('rejects writes without a parent and preserves bytes, stamps and hard-link identity', () => {
  expect(() => files.writeFileSync(`${root}/missing/value`, 'x')).toThrow('ENOENT')
  files.mkdirSync(root)
  files.writeFileSync(`${root}/first`, 'é')
  const before = files.statSync(`${root}/first`)
  expect(before.size).toBe(2)
  files.linkSync(`${root}/first`, `${root}/second`)
  expect(files.statSync(`${root}/second`).ino).toBe(before.ino)
  expect(() => files.linkSync(`${root}/first`, `${root}/second`)).toThrow('EEXIST')
  files.writeFileSync(`${root}/first`, 'different')
  expect(files.readFileSync(`${root}/second`, 'utf8')).toBe('different')
  expect(files.statSync(`${root}/first`).mtimeMs).toBeGreaterThan(before.mtimeMs)
})

it('runs the unmodified entry and records exact output and writes at two shifted instants', () => {
  files.mkdirSync(root)
  const file = `${root}/entry.mjs`
  files.writeFileSync(file, 'process.stdout.write(JSON.stringify({at: Date.now(), argv: process.argv.slice(2)}));')
  expect(runPlugin(file, { now: 1000, args: ['--value', 'é'] })).toEqual({ status: 0, stdout: '{"at":1000,"argv":["--value","é"]}', stderr: '' })
  expect(runPlugin(file, { now: 31_536_001_000, args: ['--value', 'é'] })).toEqual({ status: 0, stdout: '{"at":31536001000,"argv":["--value","é"]}', stderr: '' })
})

it('preserves explicit exit codes through a script catch and handles import-time activation', () => {
  files.mkdirSync(root)
  const file = `${root}/entry.mjs`
  files.writeFileSync(file, 'try { process.stdout.write("before"); process.exit(129) } catch(error) { process.stdout.write("caught") }')
  expect(runPlugin(file)).toEqual({ status: 129, stdout: 'before', stderr: '' })
  files.writeFileSync(file, 'export const value = 7; process.stdout.write("imported")')
  expect(importPlugin(file).value).toBe(7)
  expect(runPlugin(file)).toEqual({ status: 0, stdout: 'imported', stderr: '' })
})

it('clock defaults remain the documented fixed epoch and explicit instants retain UTC formatting', () => {
  const Clock = fixedDate()
  expect(Clock.now()).toBe(1796126400000)
  expect(new Clock(1000).toISOString()).toBe('1970-01-01T00:00:01.000Z')
})

it('the unchanged production clock default is used when the cache clock is omitted', () => {
  const file = fileURLToPath(new URL('../../../../plugin/bin/lib/host/lane-record-cache.mjs', import.meta.url))
  const { createLaneRecordCache } = importPlugin(file, { now: 10000 })
  let reads = 0
  const cache = createLaneRecordCache({ stat: () => ({ dev: 1, ino: 2, size: 3, mtimeMs: 7000, ctimeMs: 7000 }),
    readFile: () => { reads++; return '{"runId":"1-2"}' } })
  cache.read('/fixture'); cache.read('/fixture')
  expect(reads).toBe(1)
})

it('executes a required preload before the script and preserves thrown read failures', () => {
  files.mkdirSync(root)
  files.writeFileSync(`${root}/data`, 'distinct')
  files.writeFileSync(`${root}/preload.cjs`, `const fs = require('node:fs'); const read = fs.readFileSync;
    fs.readFileSync = (file, ...args) => { if (file === '${root}/data') throw new Error('whole transcript read'); return read(file, ...args) }`)
  files.writeFileSync(`${root}/entry.mjs`, `import fs from 'node:fs'; process.stdout.write(fs.readFileSync('${root}/data', 'utf8'))`)
  expect(() => runPlugin(`${root}/entry.mjs`, { env: { NODE_OPTIONS: `--require ${root}/preload.cjs` } })).toThrow('whole transcript read')
  expect(runPlugin(`${root}/entry.mjs`).stdout).toBe('distinct')
})

it('uses explicit real filesystem operations without changing stdin, output or file descriptors', () => {
  const privateRoot = fs.mkdtempSync(join(tmpdir(), 'wt-loader-real-'))
  try {
    const file = fileURLToPath(new URL('../../../../plugin/bin/lib/private-loader-fixture.mjs', import.meta.url))
    const data = join(privateRoot, 'data')
    fs.writeFileSync(data, 'é')
    files.mkdirSync(file.slice(0, file.lastIndexOf('/')), { recursive: true })
    files.writeFileSync(file, `import fs from 'node:fs';
      const target = fs.readFileSync(0, 'utf8');
      fs.writeSync(1, fs.readFileSync(target, 'utf8'));
      fs.writeSync(2, 'diagnostic');
      const fd = fs.openSync(target, 'a'); fs.writeSync(fd, '!'); fs.closeSync(fd);`)
    expect(runPlugin(file, { realFilesystem: true, fs, input: data })).toEqual({ status: 0, stdout: 'é', stderr: 'diagnostic' })
    expect(fs.readFileSync(data, 'utf8')).toBe('é!')
    expect(() => fs.writeFileSync(join(privateRoot, 'missing/data'), 'x')).toThrow('ENOENT')
    files.rmSync(file)
    files.writeFileSync(file, `import { dirname } from 'node:path'; process.stdout.write(dirname('/fixture/root'))`)
    expect(runPlugin(file, { realFilesystem: true, fs }).stdout).toBe('/fixture')
    expect(runPlugin(file, { realFilesystem: true, fs, path: { dirname: () => '/private-anchor' } }).stdout).toBe('/private-anchor')
    files.rmSync(file)
  } finally { fs.rmSync(privateRoot, { recursive: true, force: true }) }
})

it('does not let loader output interception swallow writes to an owned descriptor', () => {
  const privateRoot = fs.mkdtempSync(join(tmpdir(), 'wt-loader-descriptor-'))
  try {
    const file = `${root}/descriptor.mjs`, data = join(privateRoot, 'data')
    files.mkdirSync(root)
    files.writeFileSync(file, `import fs from 'node:fs';
      const fd = fs.openSync(process.argv[2], 'w'); fs.writeSync(fd, 'é'); fs.closeSync(fd);`)
    expect(runPlugin(file, { realFilesystem: true, fs, args: [data] })).toEqual({ status: 0, stdout: '', stderr: '' })
    expect(fs.readFileSync(data, 'utf8')).toBe('é')
  } finally { fs.rmSync(privateRoot, { recursive: true, force: true }) }
})
