type PathSyntax = Pick<typeof import('node:path'), 'join' | 'normalize' | 'parse' | 'resolve' | 'sep'>
export function hostDirectory(directory: string, paths?: PathSyntax): string
export function hostTmpdir(): string
export function hostSpelling(asked: string, answer: string, paths?: PathSyntax): string
export function isUnder(root: string, file: string, paths?: PathSyntax): boolean
export function onHostVolume<T extends object>(files: T, paths?: PathSyntax): T
export function refuseRenameOverOpenFile<T extends object>(files: T, windows?: boolean, paths?: PathSyntax): T
