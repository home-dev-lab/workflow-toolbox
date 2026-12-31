import { existsSync } from 'node:fs'
import { fileEvent } from './file-event.mjs'

// Register before inspecting: a rename between the check and registration cannot be lost.
export function observeDirectory(root, check, child) {
  const waiting = fileEvent(root, check, { child, description: `covered command publication in ${root}` })
  return waiting.promise.finally(waiting.close)
}

export const startedWriter = `function publishStarted(file, content) {
  const temporary = file + '.' + process.pid + '.tmp'
  fs.writeFileSync(temporary, content)
  fs.renameSync(temporary, file)
}`

export const waitForStarted = (root, file, child) => observeDirectory(root, () => existsSync(file), child)
