import path from 'node:path'
import { windowsImage } from './windows-image.mjs'

const HARDENED_GIT_CONFIG = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null']

export function briefEvidenceLines(receipt, upper = false, noGateSectionReason = null) {
  if (!upper) return [`brief=${receipt.path}`, `brief_age=${receipt.age}`, `brief_heading=${receipt.heading}`, `brief_sha256=${receipt.sha256}`]
  return [
    `BRIEF_PATH=${receipt.path}`,
    `BRIEF_AGE=${receipt.age}`,
    `BRIEF_HEADING=${receipt.heading}`,
    `BRIEF_SHA256=${receipt.sha256}`,
    ...(noGateSectionReason ? [`NO_GATE_SECTION_REASON=${JSON.stringify(noGateSectionReason)}`] : []),
  ]
}

// A child that printed `true` and then timed out, was killed or exited non-zero did not confirm anything.
// A signalled child always reports `status: null`, so the status check covers signals too.
function gitConfirmedWorktree(result) {
  return !result.error && result.status === 0 && result.stdout.trim() === 'true'
}

export function checkGitWorktree(dir, effects) {
  const result = effects.spawnSync('git', [...HARDENED_GIT_CONFIG, '-C', dir, 'rev-parse', '--is-inside-work-tree'], {
    encoding: 'utf8',
    env: { ...effects.process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  })
  if (result.error?.code === 'ENOENT') {
    effects.process.stderr.write(`wt-lane: git is unavailable; cannot verify --dir: ${dir}\n`)
    return false
  }
  if (!gitConfirmedWorktree(result)) {
    effects.process.stderr.write(`wt-lane: --dir is not inside a git work tree: ${dir}\n`)
    effects.process.stderr.write('wt-lane: expected a directory inside a git work tree.\n')
    effects.process.stderr.write(`wt-lane: remedy: git worktree add ${dir} <branch>, or pass --allow-no-git for a deliberate non-repo lane.\n`)
    return false
  }
  return true
}

function receiptPrefix(file, effects) {
  try {
    const first = effects.readFileSync(file, 'utf8').split(/\r?\n/, 1)[0]
    return /^LANE_NONCE=/.test(first) ? `${first}\n` : ''
  } catch { return '' }
}

export function writeLaneStage(file, stage, { reset = false, runId = null, header = [] } = {}, effects) {
  try {
    effects.mkdirSync(path.dirname(file), { recursive: true })
    const line = `${new effects.Date().toISOString()} stage=${stage}\n`
    if (!reset) { effects.appendFileSync(file, line); return }
    let initial = receiptPrefix(file, effects)
    if (runId) initial += `LANE_RUN_ID=${runId}\n`
    if (header.length) initial += `${header.join('\n')}\n`
    effects.writeFileSync(file, `${initial}${line}`)
  } catch { /* best effort diagnostic */ }
}

// The caller supplies its original process-start estimate; importing this module reads no clock.
export function fallbackLauncherIdentity(startedAt, launcher = process) {
  return launcher.platform === 'win32'
    ? { argv: launcher.argv, startTime: startedAt, startTimeApproximate: true, image: windowsImage(launcher.execPath) }
    : { argv: launcher.argv, startTime: null }
}
