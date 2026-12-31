export function permissionDenied() {
  throw Object.assign(new Error('denied'), { code: 'EACCES' })
}

export function missingFile() {
  throw Object.assign(new Error('missing'), { code: 'ENOENT' })
}
