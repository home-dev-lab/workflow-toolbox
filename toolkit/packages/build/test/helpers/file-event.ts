import { watch } from 'node:fs'

// Subscribe before inspecting: a publication between the read and watch cannot be lost.
export function fileEvent(directory: string, complete: () => boolean) {
  let resolve!: () => void
  let reject!: (error: unknown) => void
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no })
  const close = () => watcher.close()
  const inspect = () => {
    try { if (complete()) { close(); resolve() } } catch (error) { close(); reject(error) }
  }
  const watcher = watch(directory, inspect)
  watcher.on('error', (error) => { close(); reject(error) })
  inspect()
  return { promise, close }
}
