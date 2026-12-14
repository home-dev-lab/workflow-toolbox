import { existsSync, watch } from 'node:fs'

// Register before inspecting: a rename between the check and registration cannot be lost.
export function observeDirectory(root, check, child) {
  let watcher
  let closed
  const ready = new Promise((resolve, reject) => {
    const sample = () => {
      try { if (check()) { cleanup(); resolve() } } catch (error) { cleanup(); reject(error) }
    }
    const cleanup = () => { watcher?.close(); child?.off('close', closed) }
    closed = () => { cleanup(); reject(new Error('covered command exited before publication')) }
    watcher = watch(root, sample)
    watcher.on('error', (error) => { cleanup(); reject(error) })
    child?.once('close', closed)
    sample()
  })
  return ready
}

export const startedWriter = `function publishStarted(file, content) {
  const temporary = file + '.' + process.pid + '.tmp'
  fs.writeFileSync(temporary, content)
  fs.renameSync(temporary, file)
}`

export const waitForStarted = (root, file, child) => observeDirectory(root, () => existsSync(file), child)
