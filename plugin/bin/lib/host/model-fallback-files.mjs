import { appendFileSync, existsSync, readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

export const readText = (file) => readFileSync(file, 'utf8')
export const entries = (directory, options) => readdirSync(directory, options)
export const readStdin = () => readFileSync(0, 'utf8')
export function appendWarnings(log, report, text) {
  appendFileSync(log, text)
  if (existsSync(report)) appendFileSync(report, `\n${text}`)
}
export function expandHome(value) {
  if (typeof value !== 'string') return null
  return /^~[\\/]/.test(value) ? path.join(homedir(), value.slice(2)) : value
}
