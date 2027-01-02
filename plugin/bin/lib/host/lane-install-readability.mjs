import { accessSync, constants, existsSync, realpathSync, statSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { laneSandboxReadRemedyAllowed, resolveLaneSandbox, suiteLockCli } from './lane-sandbox.mjs'
import { resolvedBinary } from '../resolved-binary.mjs'
import { quoteRemedyWord } from '../remedy-quote.mjs'
import { inspectInstallTree } from './lane-install-tree.mjs'

export function resolveInstallSandbox(cwd, env) {
  const binary = resolvedBinary('opencode', env, { accessSyncFn: accessSync, constants, platform: process.platform,
    realpathSyncFn: realpathSync, statSyncFn: statSync, pathApi: path })
  const sandbox = resolveLaneSandbox({ profile: 'opencode', bin: binary, args: ['--dir', cwd], cwd, env,
    paths: { readable: [path.dirname(path.dirname(suiteLockCli()))] } })
  return { ...sandbox, env }
}

// Exact bigint identity, including directories: an empty bind ancestor is not an install.
// Search permission suffices for a directory; a listing is not required by module resolution.
const INSTALL_PROBE = `const fs=require('node:fs');let data='';process.stdin.setEncoding('utf8');process.stdin.on('data',s=>data+=s);process.stdin.on('end',()=>{const answer={};for(const p of JSON.parse(data)){try{const i=fs.statSync(p,{bigint:true});fs.accessSync(p,i.isDirectory()?fs.constants.X_OK:fs.constants.R_OK);answer[p]=i.dev+':'+i.ino}catch(e){answer[p]={unknown:e.code||e.message}}}process.stdout.write(JSON.stringify(answer))})`

function probeInstallPaths(paths, sandbox) {
  const [command, args] = sandbox.wrap(process.execPath, ['-e', INSTALL_PROBE])
  const result = spawnSync(command, args, { env: sandbox.env, input: JSON.stringify(paths), encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'], timeout: 15_000, maxBuffer: 8 * 1024 * 1024 })
  if (result.error || result.signal || result.status !== 0) {
    const detail = [result.error?.message, result.stderr, result.signal, result.status].find(value => value !== undefined && value !== null && String(value).trim() !== '')
    throw new Error(`install-probe-unknown: ${detail}`)
  }
  return JSON.parse(result.stdout)
}

function installRemedy(candidate) {
  const command = existsSync(path.join(candidate, 'package-lock.json')) && !existsSync(path.join(candidate, 'pnpm-lock.yaml'))
    ? 'npm ci --offline' : 'CI=true pnpm install --frozen-lockfile --offline'
  return `Install the dependencies as real directories inside the worktree on the host: (cd ${quoteRemedyWord(candidate, true)} && ${command})`
}

const ESCAPE = 'or pass --allow-missing-install for a lane that needs no dependencies.'

function installReadRemedy({ candidate, target }, env) {
  const read = laneSandboxReadRemedyAllowed(target, env) ? `, or expose the target read-only with WT_LANE_SANDBOX_READ=${quoteRemedyWord(target, true)}` : ''
  return `${installRemedy(candidate)}${read}, ${ESCAPE}`
}

function contains(candidate, file) {
  const relative = path.relative(candidate, file)
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

function failedProject(error, candidates, fallback) {
  if (typeof error.file !== 'string') return fallback
  const candidate = candidates.filter(base => contains(base, error.file)).sort((a, b) => b.length - a.length)[0] ?? fallback
  const parts = path.relative(candidate, error.file).split(path.sep), at = parts.indexOf('node_modules')
  return at >= 0 ? path.join(candidate, ...parts.slice(0, at)) : candidate
}

function hiddenInstallRefusal(paths, observed, sandbox) {
  const hidden = paths.find(({ modules, identity }) => observed?.[modules] !== identity)
  if (!hidden) return null
  const reason = observed?.[hidden.modules]?.unknown ?? 'identity mismatch'
  return `Refused: linked dependencies ${hidden.modules} (link ${hidden.link}, real target ${hidden.target}) are outside the lane sandbox readable/writable set (${sandbox.kind}) (install-readability-unknown: ${reason}). ${installReadRemedy(hidden, sandbox.env)}`
}

function installInventory(candidates) {
  try { return { paths: inspectInstallTree(candidates).paths, error: null } }
  catch (error) { return { paths: [], error } }
}

export function nodeModulesReadRefusal(candidates, resolveSandbox) {
  const { paths, error } = installInventory(candidates)
  if (!paths.length && !error) return null
  let sandbox
  try {
    sandbox = resolveSandbox()
    if (sandbox.kind === 'none') return null
    if (error) throw error
    return hiddenInstallRefusal(paths, probeInstallPaths(paths.map(({ modules }) => modules), sandbox), sandbox)
  } catch (error) {
    const candidate = failedProject(error, candidates, paths[0]?.candidate ?? candidates[0])
    return `Refused: cannot verify the dependency install of ${candidate} in the lane sandbox (${error.message}). ${installRemedy(candidate)}, ${ESCAPE}`
  } finally { sandbox?.dispose() }
}
