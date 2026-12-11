import { writeOutput } from './host/wave-facts.mjs'

export { writeOutput }

const cell = (text) => String(text ?? '').replaceAll('|', '\\|').replace(/[\r\n]+/g, ' ')
export function writeFacts(facts, out) {
  const lines = ['# Wave facts', '', `Generated: ${facts.generatedAt}`, '', '| Card | Check | Status | Result | Reason |', '| --- | --- | --- | --- | --- |']
  for (const card of facts.cards) {
    for (const [name, check] of Object.entries(card.checks)) {
      lines.push(`| ${cell(card.id)} | ${name} | ${check.status} | ${check.result ?? '—'} | ${cell(check.reason)} |`)
    }
  }
  writeOutput(out, 'facts.json', `${JSON.stringify(facts, null, 2)}\n`)
  writeOutput(out, 'facts.md', `${lines.join('\n')}\n`)
}
