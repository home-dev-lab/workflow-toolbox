// Shared by shipped-dts-dependency-gate.test.ts and its integration twin.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import ts from 'typescript'

const REPO_ROOT = fileURLToPath(new URL('../../../../..', import.meta.url))
export const PACKAGES_DIR = join(REPO_ROOT, 'toolkit/packages')
const NODE_BUILTINS = new Set(builtinModules)

export type PackageManifest = {
  name: string
  private?: boolean
  dependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
}

type Finding = {
  packageName: string
  specifier: string
  declaration: string
}

function packageNameFor(specifier: string): string {
  if (specifier.startsWith('@')) return specifier.split('/').slice(0, 2).join('/')
  return specifier.split('/')[0]!
}

function declarationFiles(dir: string): string[] {
  if (!existsSync(dir)) throw new Error(`published declaration directory is missing: ${dir}`)
  const files: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...declarationFiles(path))
    else if (entry.isFile() && entry.name.endsWith('.d.ts')) files.push(path)
  }
  return files
}

export function undeclaredImports(manifest: PackageManifest, distDir: string): Finding[] {
  const allowed = new Set([
    manifest.name,
    ...Object.keys(manifest.dependencies ?? {}),
    ...Object.keys(manifest.peerDependencies ?? {}),
  ])
  const findings: Finding[] = []
  const seen = new Set<string>()
  for (const declaration of declarationFiles(distDir)) {
    const text = readFileSync(declaration, 'utf8')
    for (const imported of ts.preProcessFile(text, true, true).importedFiles) {
      const specifier = imported.fileName
      if (
        specifier.startsWith('.') ||
        specifier.startsWith('node:') ||
        NODE_BUILTINS.has(specifier) ||
        allowed.has(packageNameFor(specifier))
      ) continue
      const key = `${manifest.name}\u0000${specifier}`
      if (!seen.has(key)) {
        seen.add(key)
        findings.push({ packageName: manifest.name, specifier, declaration })
      }
    }
  }
  return findings
}

export function publishedPackages(): Array<{ manifest: PackageManifest; dir: string }> {
  return readdirSync(PACKAGES_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const dir = join(PACKAGES_DIR, entry.name)
      return { manifest: JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as PackageManifest, dir }
    })
    // A CHANGELOG is this repository's release anchor: public packages without
    // one (currently comm) have not been published and have no shipped artifact.
    .filter(({ manifest, dir }) => manifest.private !== true && existsSync(join(dir, 'CHANGELOG.md')))
}
