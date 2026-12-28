import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export function loadScanState(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return {} }
}

export function saveScanState(file, state) {
  const temporary = `${file}.${process.pid}.tmp`
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(temporary, JSON.stringify(state), 'utf8')
    renameSync(temporary, file)
  } catch { /* Bookkeeping failure repeats work. */ }
}

export function scanEntries(directory, options) {
  return readdirSync(directory, options)
}

export function scanStat(file) {
  return statSync(file)
}
