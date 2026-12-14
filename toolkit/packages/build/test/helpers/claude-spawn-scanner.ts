import * as realFs from 'node:fs'
import { join, relative } from 'node:path'

type Files = Pick<typeof realFs, 'readdirSync' | 'statSync' | 'readFileSync'>
const SPAWN = /\b(?:spawn|spawnSync|execFile|execFileSync|execa)\(\s*(?:CLAUDE\b|['"`]claude['"`])|\bexec(?:Sync)?\(\s*['"`]claude\s/
const SHELL_LAUNCH = /['"`](?:env [^'"`]*?)?claude --(?:model|plugin-dir|setting-sources)|\$\(\s*claude\s/
const SEALED_MARK = /\bsealed\.env\b|\bsealedClaudeEnv\(/

function walk(fs: Files, dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist' || entry.startsWith('.')) continue
    const full = join(dir, entry)
    if (fs.statSync(full).isDirectory()) walk(fs, full, out)
    else if (/\.(?:[cm]?[jt]s|sh)$/.test(entry) && /(?:^|[/\\])(?:test|fixtures)[/\\]|\.test\./.test(full)) out.push(full)
  }
  return out
}

export function unsealedClaudeSpawns(root: string, fs: Files = realFs): string[] {
  const hits: string[] = []
  for (const file of walk(fs, join(root, 'toolkit')).concat(walk(fs, join(root, 'plugins')))) {
    fs.readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
      if ((SPAWN.test(line) || SHELL_LAUNCH.test(line)) && !SEALED_MARK.test(line)) hits.push(`${relative(root, file).replaceAll('\\', '/')}:${i + 1}`)
    })
  }
  return hits
}
