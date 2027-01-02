import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

// Never follow a lane-created symlink at a runner-owned publication path.
export function writeLaneRegularFile(file, content, options = {}) {
  try { if (!fs.lstatSync(file).isFile()) fs.rmSync(file, { recursive: true, force: true }) } catch (error) { if (error.code !== 'ENOENT') throw error }
  if (options.flag === 'wx') return fs.writeFileSync(file, content, options)
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    fs.writeFileSync(temporary, content, { ...options, flag: 'wx' })
    fs.renameSync(temporary, file)
  } finally { fs.rmSync(temporary, { force: true }) }
}

// Publishes the whole content or nothing. Unlike writeLaneRegularFile it never removes what already sits at the
// path: a directory there is a refusal.
export function publishWholeFile(file, content) {
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  fs.mkdirSync(path.dirname(file), { recursive: true })
  try {
    fs.writeFileSync(temporary, content, { flag: 'wx' })
    fs.renameSync(temporary, file)
  } catch (error) {
    try { fs.rmSync(temporary, { force: true }) } catch (cleanup) {
      throw new Error(`${error.message}; cannot clean ${temporary}: ${cleanup.message}`, { cause: error })
    }
    throw error
  }
}
