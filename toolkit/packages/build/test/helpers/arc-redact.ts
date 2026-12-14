import { readFileSync } from 'node:fs'
import vm from 'node:vm'

export function loadRedact(): (text: unknown) => string {
  const source = readFileSync(new URL('../../../../../plugin/bin/wt-arc-watch.mjs', import.meta.url), 'utf8')
  const body = source.match(/^function redact\(text\) \{[\s\S]*?\n\}/m)?.[0]
  if (!body) throw new Error('function redact(text) not found in wt-arc-watch.mjs')
  return vm.runInNewContext(`${body}; redact`, { String }) as (text: unknown) => string
}
