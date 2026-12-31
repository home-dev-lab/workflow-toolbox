import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export function hasEvalOrPrintOption(execArgv) {
  return execArgv.some((option) => /^(?:-e|-p|-pe|-ep|--eval(?:=.*)?|--print(?:=.*)?)$/.test(option))
}

export function isInvokedDirectly(importMetaUrl, argvPath = process.argv[1]) {
  if (arguments.length < 2 && hasEvalOrPrintOption(process.execArgv ?? [])) return false
  if (!argvPath) return false
  try {
    const moduleUrl = new URL(importMetaUrl)
    if (moduleUrl.search || moduleUrl.hash) return false
    return realpathSync(argvPath) === realpathSync(fileURLToPath(moduleUrl))
  } catch {
    return false
  }
}
