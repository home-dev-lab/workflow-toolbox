import { readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'

export function readArtifactScriptSource(file) {
  const target = realpathSync(file)
  if (!['.html', '.htm'].includes(path.extname(target).toLowerCase())) return null
  return readFileSync(target)
}
