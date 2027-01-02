import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'

const root = fileURLToPath(new URL('../../', import.meta.url))

export function pluginTestFixture(name) {
  const scratch = mkdtempSync(join(tmpdir(), 'wt-plugin-tests-'))
  const source = join(root, 'plugins', name)
  const directory = join(scratch, 'plugins', name)
  cpSync(source, directory, { recursive: true })
  const tests = join(root, 'toolkit/test-support/plugins', name)
  if (existsSync(tests)) cpSync(tests, directory, { recursive: true })
  normalizeLegacyChatFixtures(name, directory)
  return { directory, dispose: () => rmSync(scratch, { recursive: true, force: true }) }
}

function normalizeLegacyChatFixtures(name, directory) {
  if (name !== 'wt-secret-guard') return
  const planner = join(directory, 'hooks/key-repair-round3-locks.mjs')
  writeFileSync(planner, readFileSync(planner, 'utf8').replace('../../../../../plugins/wt-secret-guard/hooks/prompt-storage.js', './prompt-storage.js'))
  // Both historical aliases exercise the same adapter; a fixture uses one configured prefix.
  for (const file of ['hooks/hooks.selftest.mjs', 'hooks/revision-locks.mjs', 'hooks/release-line-locks.mjs']) {
    const target = join(directory, file)
    writeFileSync(target, readFileSync(target, 'utf8').replaceAll('mcp__plugin_atrium_atrium__', 'mcp__atrium__'))
  }
}

export async function runPluginTests(name, args = ['--test']) {
  const fixture = pluginTestFixture(name)
  try {
    return await new Promise((done) => {
      const child = spawn(process.execPath, args, { cwd: fixture.directory, env: process.env, stdio: 'inherit' })
      child.once('error', () => done(1))
      child.once('exit', (code) => done(code ?? 1))
    })
  } finally { fixture.dispose() }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [name, ...args] = process.argv.slice(2)
  if (!/^(?:wt-secret-guard|wt-deep-search|wt-rules-on-demand)$/.test(name || '')) {
    process.stderr.write('Usage: plugin-test-runner.mjs <plugin-name> [node arguments]\n')
    process.exitCode = 2
  } else process.exitCode = await runPluginTests(name, args.length ? args : ['--test'])
}
