import * as fs from 'node:fs'
import * as promises from 'node:fs/promises'
import path from 'node:path'

type Mode = 'sync' | 'bounded-posix' | 'bounded-windows'

export async function observeSnapshotLinkOrder(modulePath: string, file: string, mode: Mode) {
  const events: string[] = []
  const source = fs.readFileSync(modulePath, 'utf8')
    .replace(/^import .+ from .+$/gm, '').replace(/^export /gm, '')
  const bindings = mode === 'sync' ? {
    lstatSync: () => { events.push('lstat'); return fs.lstatSync(file) },
    realpathSync: { native: () => { events.push('realpath'); return fs.realpathSync.native(file) } },
  } : boundedBindings(file, mode, events)
  const state = { budget: { check() {}, entry() {}, bytes() {} }, links: [] }
  const invoke = new Function(...Object.keys(bindings), 'path', 'file', 'state', `${source}
    return copyEntry(file, file + '-copy', state, false);`)
  let error: string | undefined
  try { await invoke(...Object.values(bindings), path, file, state) }
  catch (cause) { error = (cause as Error).message }
  return { events, error }
}

function boundedBindings(file: string, mode: Mode, events: string[]) {
  return {
    process: { platform: mode === 'bounded-windows' ? 'win32' : 'linux' },
    checkSourceParents: async () => {},
    lstat: async () => { events.push('lstat'); return promises.lstat(file) },
    realpath: async () => { events.push('realpath'); return promises.realpath(file) },
    readlink: async () => promises.readlink(file),
    targetStat: async () => { events.push('stat'); return promises.stat(file) },
    symlink: async () => { events.push('symlink') },
  }
}
