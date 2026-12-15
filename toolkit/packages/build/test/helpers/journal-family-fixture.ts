import { join } from 'node:path'
import { hookSandbox } from './hook-sandbox.js'
import { spawnSync } from '../../../../test-support/bounded-hook-spawn.mjs'
import { mkdtempSync as diskTemp, rmSync as diskRemove, readdirSync as diskDirectory, readFileSync as diskRead } from 'node:fs'
import { tmpdir as diskTmpdir } from 'node:os'
import { resolve } from 'node:path'
import { sealRuleNarrative as diskSeal } from '../../../../test-support/rule-narrative-stub.js'

export function journalFamilyFixture() {
  const sandbox = hookSandbox()
  const fs = sandbox.fs
  const process = { execPath: 'node', env: {} }
  const tmpdir = () => '/fixture'
  const mkdtempSync = (prefix: string) => fs.mkdtempSync(prefix)
  const readdirSync = (path: string) => fs.readdirSync(path) as string[]
  const readFileSync = (path: string, encoding: string) => String(fs.readFileSync(path, encoding))
  const initGitRepo = (dir: string) => {
    fs.mkdirSync(join(dir, '.git'), { recursive: true })
  }
  const sealRuleNarrative = (_root: string, env: NodeJS.ProcessEnv) => env
  const run = (file: string, input: Record<string, unknown>, env: NodeJS.ProcessEnv) => {
    if (file === 'wt-rule-convention-guard-hook.mjs') return runRule(file, input, env, sandbox)
    return sandbox.run(file, input, env)
  }
  return { sandbox, process, tmpdir, mkdtempSync, readdirSync, readFileSync, initGitRepo, sealRuleNarrative, run,
    mkdirSync: fs.mkdirSync, rmSync: fs.rmSync, writeFileSync: fs.writeFileSync, existsSync: fs.existsSync }
}

// The asynchronous narrative CLI remains an integration reach until its caller can await it.
function runRule(file: string, input: Record<string, unknown>, env: NodeJS.ProcessEnv, sandbox: ReturnType<typeof hookSandbox>) {
  const root = diskTemp(join(diskTmpdir(), 'wt-rule-family-'))
  try {
    const result = spawnSync(globalThis.process.execPath, [resolve(import.meta.dirname, '../../../../../plugin/bin', file)], {
      input: JSON.stringify(input), encoding: 'utf8', env: diskSeal(root, { WT_GUARD_JOURNAL_DIR: root }),
    })
    for (const name of diskDirectory(root).filter(name => name.endsWith('.ndjson'))) {
      sandbox.fs.writeFileSync(join(env.WT_GUARD_JOURNAL_DIR!, name), diskRead(join(root, name)))
    }
    return result
  } finally { diskRemove(root, { recursive: true, force: true }) }
}
