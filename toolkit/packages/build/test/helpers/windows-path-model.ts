// Path syntax of Node on Windows, modelled on any runner. `path.win32` alone is not that model: on a POSIX runner
// its `resolve` reads the runner's drive-less cwd, so a rooted path such as `\fixture` stays drive-less, where Node
// on a Windows runner puts it on the cwd's drive (`D:\fixture`, the checkout drive of GitHub's Windows runners).
// File URLs follow the same syntax: https://nodejs.org/api/url.html#urlfileurltopathurl-options documents the
// `windows` option ("true if the path should be return as a windows filepath").
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export type PathModule = typeof path.posix

/** `node:path` as Node on Windows answers it, with the process cwd on a drive. */
export function windowsPath(cwd = 'D:\\a\\workflow-toolbox\\workflow-toolbox'): PathModule {
  const resolve = (...parts: string[]) => path.win32.resolve(cwd, ...parts)
  const win32 = { ...path.win32, resolve }
  return { ...win32, win32, posix: path.posix } as PathModule
}

export interface PathModel {
  name: 'posix' | 'win32'
  path: PathModule
  fileURLToPath: (url: URL | string) => string
  pathToFileURL: (file: string) => URL
}

/** The two path syntaxes a test exercises on every runner: POSIX and Windows. */
export const pathModels: PathModel[] = [
  { name: 'posix', path: path.posix,
    fileURLToPath: url => fileURLToPath(url, { windows: false }),
    pathToFileURL: file => pathToFileURL(file, { windows: false }) },
  { name: 'win32', path: windowsPath(),
    fileURLToPath: url => fileURLToPath(url, { windows: true }),
    pathToFileURL: file => pathToFileURL(file, { windows: true }) },
]
