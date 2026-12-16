import path from 'node:path'
import { isInvokedDirectly } from '../../../plugin/bin/lib/host/entry-guard.mjs'
import { inventoryFor } from './classify-dependencies.mjs'

export function inventoryTotals(rows) {
  const verdicts = { convert: 0, clean: 0, 'keep-integration': 0 }
  const families = {}
  for (const row of rows) {
    verdicts[row.verdict]++
    for (const family of row.families) families[family] = (families[family] ?? 0) + 1
  }
  return { files: rows.length, verdicts, families }
}

export function printInventory(root, output = console.log) {
  const rows = inventoryFor(root, {}, row => {
    output(`${row.verdict}\t${row.file}\t${row.families.join(',') || '-'}`)
    for (const evidence of row.evidence) output(`  ${evidence.line}: ${evidence.text}`)
  })
  const totals = inventoryTotals(rows)
  output(`TOTALS ${JSON.stringify(totals)}`)
  return totals
}

if (isInvokedDirectly(import.meta.url)) {
  printInventory(path.resolve(process.argv[2] ?? '..'))
}
