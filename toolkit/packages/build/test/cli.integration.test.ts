// Integration: native tsx activation and Node's real bin-symlink resolution are the behaviours under test.
import { afterEach, expect, it } from 'vitest'
import * as fs from 'node:fs'
import { createRequire } from 'node:module'
import * as os from 'node:os'
import * as path from 'node:path'
import * as cp from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { sealedPluginCliEnv } from './helpers/sealed-plugin-cli-env.js'

const directory = path.dirname(fileURLToPath(import.meta.url))
const FIXTURES = path.join(directory, 'fixtures')
const PACKAGE_ROOT = path.resolve(directory, '..')
const TSX_CLI = createRequire(path.join(PACKAGE_ROOT, 'package.json')).resolve('tsx/cli')
const cleanup: Array<() => void> = []
afterEach(() => { for (const remove of cleanup.splice(0)) remove() })

function makeTmpDir() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-cli-entry-'))
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

function invoke(entry: string, outDir: string) {
  return new Promise<void>((resolve, reject) => {
    const proc = cp.execFile(process.execPath, [TSX_CLI, entry, 'build',
      path.join(FIXTURES, 'hello.workflow.ts'), '--out-dir', outDir], {
      cwd: PACKAGE_ROOT, timeout: 60_000, env: sealedPluginCliEnv(makeTmpDir()),
    }, (err, stdout, stderr) => {
      if (err) reject(new Error(`spawn failed (exit ${err.code ?? '?'}):\nSTDOUT: ${stdout}\nSTDERR: ${stderr}`))
      else resolve()
    })
    proc.stdout?.on('data', () => { /* captured above */ })
    proc.stderr?.on('data', () => { /* captured above */ })
  })
}

it('pnpm exec tsx src/cli.ts build hello fixture exits 0 and writes file', async () => {
  const outDir = makeTmpDir()
  await invoke('src/cli.ts', outDir)
  expect(fs.existsSync(path.join(outDir, 'wt-fixture-hello.js'))).toBe(true)
}, 90_000)

it('runs main() when invoked through a symlink (bin-symlink entry-guard regression)', async () => {
  const outDir = makeTmpDir()
  const link = path.join(makeTmpDir(), 'wt-link.ts')
  fs.symlinkSync(path.join(PACKAGE_ROOT, 'src', 'cli.ts'), link)
  await invoke(link, outDir)
  expect(fs.existsSync(path.join(outDir, 'wt-fixture-hello.js'))).toBe(true)
}, 90_000)
