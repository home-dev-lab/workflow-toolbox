import { unitHost, runEntry } from './unit-host.mjs'
import { fixtureFs } from './lot-memory-fs.js'

export const mkdtempSync = fixtureFs.mkdtempSync
export function runPrivateCli(binary: string, argv: string[], options: { input?: string; encoding?: string; env?: NodeJS.ProcessEnv }) {
  if (binary !== 'node' || options.encoding !== 'utf8') throw new Error('expected node with utf8 output')
  const host = unitHost({ fs: fixtureFs, env: options.env ?? {} })
  return runEntry(host, argv[0]!, options.input ?? '', argv.slice(1))
}
