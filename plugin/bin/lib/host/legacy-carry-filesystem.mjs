import fs from 'node:fs'

// Default host access for the legacy state carry-over in plugin-data-dir.mjs; an injected
// filesystem (tests) replaces this object with the same narrow surface.
export const legacyCarryFilesystem = {
  existsSync: (path) => fs.existsSync(path),
  readdirSync: (path) => fs.readdirSync(path),
  mkdirSync: (path, options) => fs.mkdirSync(path, options),
  lstatSync: (path, options) => fs.lstatSync(path, options),
  renameSync: (from, to) => fs.renameSync(from, to),
  linkSync: (from, to) => fs.linkSync(from, to),
  unlinkSync: (path) => fs.unlinkSync(path),
  rmdirSync: (path) => fs.rmdirSync(path),
}
