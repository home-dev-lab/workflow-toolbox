import path from 'node:path'

export function windowsImage(command) {
  const executable = String(command || '').replace(/^"([^\"]+)".*$/, '$1')
  return { name: path.win32.basename(executable).toLowerCase().replace(/\.(?:exe|cmd|bat)$/i, ''), path: path.win32.isAbsolute(executable) ? executable : null }
}
