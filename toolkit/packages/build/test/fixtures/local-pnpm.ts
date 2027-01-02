import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const AMBIENT_PNPM_REFUSAL = "console.error('unexpected ambient pnpm invocation'); process.exit(91)\n"

// Execute the actual quality entry, including its checker nonce and failure status.
export const QUALITY_PNPM_SOURCE = String.raw`
const { readFileSync } = require('node:fs')
const { spawnSync } = require('node:child_process')
try {
  const args = process.argv.slice(2)
  if (args.length !== 2 || args[0] !== 'run' || args[1] !== 'quality') throw new Error('local pnpm only supports run quality')
  const script = JSON.parse(readFileSync('package.json', 'utf8')).scripts?.quality
  if (typeof script !== 'string' || !script.trim()) throw new Error('local pnpm requires scripts.quality')
  const result = spawnSync(script, { shell: true, stdio: 'inherit', env: process.env })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
`

export function installPnpmCommand(bin: string, source: string) {
  mkdirSync(bin, { recursive: true })
  const entry = join(bin, 'pnpm.cjs')
  writeFileSync(entry, source)
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
  writeFileSync(join(bin, 'pnpm'), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(entry)} "$@"\n`)
  chmodSync(join(bin, 'pnpm'), 0o755)
  writeFileSync(join(bin, 'pnpm.cmd'), `@"${process.execPath}" "${entry}" %*\r\n`)
}
