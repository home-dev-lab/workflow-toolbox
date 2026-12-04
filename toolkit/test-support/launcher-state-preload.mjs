// Keep subprocess fixtures on their explicit state root even inside a user namespace.
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'

const read = fs.readFileSync
fs.readFileSync = (file, ...args) => file === '/proc/self/uid_map'
  ? '0 0 4294967295' : read(file, ...args)
syncBuiltinESMExports()
