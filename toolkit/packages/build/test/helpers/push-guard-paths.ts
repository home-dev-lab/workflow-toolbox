import { win32 } from 'node:path'

// Path comparisons shared by the push-guard unit and integration files.
export function authorizationFileName(path: string) { return path.split(/[\\/]/).at(-1) }

export function sameGitDirectory(actual: string, expected: string, platform = process.platform) {
  if (platform !== 'win32') return actual === expected
  const aRoot = win32.parse(actual).root
  const eRoot = win32.parse(expected).root
  return aRoot.toLowerCase() === eRoot.toLowerCase() && actual.slice(aRoot.length) === expected.slice(eRoot.length)
}
