import { join } from 'node:path'
import { writeFileSync } from 'node:fs'
// @ts-expect-error runtime queue allocator
import { takeTicket as allocate } from '../../../../../plugin/bin/lib/host/suite-lock-queue.mjs'

// The status test consumes hostile wire data; publishing it must not require recursive JSON.stringify.
export function takeTicket(directory: string, record: unknown, seams?: Record<string, unknown>) {
  if (!record || typeof record !== 'object' || !('metadata' in record)) return allocate(directory, record, seams)
  const { metadata, ...header } = record
  const number = allocate(directory, header, seams)
  let value = metadata, depth = 0
  while (value && typeof value === 'object' && 'nested' in value) { depth++; value = value.nested }
  const raw = JSON.stringify(header).slice(0, -1) + ',"metadata":' + '{"nested":'.repeat(depth) + JSON.stringify(value) + '}'.repeat(depth) + '}\n'
  writeFileSync(join(directory, `${String(number).padStart(16, '0')}.json`), raw)
  return number
}
