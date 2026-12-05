import { pathToFileURL } from 'node:url'
import { join } from 'node:path'

// Run the actual fixture CLI in-process: repeated Node/ESLint cold starts are
// not the contract under test. Git object/index semantics and ESLint diagnostics
// are the purpose of these integration fixtures and remain real.
export async function runQualityFixture(root, args, env) {
  const previous = process.env, log = console.log, error = console.error
  const stdout = [], stderr = []
  process.env = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== undefined))
  console.log = (...items) => stdout.push(items.join(' '))
  console.error = (...items) => stderr.push(items.join(' '))
  try {
    const { runCli } = await import(pathToFileURL(join(root, 'toolkit/scripts/quality-changed.mjs')).href)
    const status = await runCli(args)
    return { status, stdout: stdout.join('\n'), stderr: stderr.join('\n') }
  } finally { process.env = previous; console.log = log; console.error = error }
}
