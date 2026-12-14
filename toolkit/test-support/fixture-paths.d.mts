import path from 'node:path'
export function fixtureKey(file: string): string
export function fixturePaths(paths?: typeof path, cwd?: string, root?: string): {
  root: string; file: (...parts: string[]) => string; url: (...parts: string[]) => URL
}
export const fixtureRoot: string
export const virtualFixturePaths: typeof path.posix
export class FixtureMap<K extends string | number, V> extends Map<K, V> {}
