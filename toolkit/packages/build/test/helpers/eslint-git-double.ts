import { refusedPrograms } from './refused-programs.js'

// The two git inventories the ESLint config and the lint gate read, answered from memory:
// - the tracked files, which only name the quality areas (the witness is the one path lint-scope.mjs requires);
// - the ignored files, which ESLint then skips. None are listed, so nothing is left out of a check for that reason.
const TRACKED = ['toolkit/scripts/lint-scope.mjs', 'plugin/bin/wt-suite-lock.mjs', 'probes/host-platform/probe.mjs']

function gitInventory(launcher: string, program: string, args: readonly string[]): unknown {
  if (program !== 'git') return undefined
  const call = args.join(' ')
  if (launcher === 'spawnSync' && call === 'ls-files -z') return { status: 0, stdout: `${TRACKED.join('\0')}\0`, stderr: '' }
  if (launcher === 'execFileSync' && call.endsWith(' ls-files --others --ignored --exclude-standard --directory -z')) return ''
  return undefined
}

export const eslintGit = refusedPrograms(gitInventory)
