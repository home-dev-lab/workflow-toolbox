#!/usr/bin/env node
// wt-adopt-check-hook.mjs — a SessionStart check that tells the session the TRUTH
// about its rule-adoption state, instead of leaving it to find out the hard way.
//
// Rules shipped inside the plugin are INERT: they never load into a session on their
// own — only a copy written by the adopt skill into a real config dir does. A
// session that never adopted gets none of the shipped methodology and no signal that
// anything is missing. This hook is the signal.
//
// At SessionStart it refreshes fingerprint-proven unedited stale rules and agents through
// install.mjs --install --refresh-only, then re-checks the physical copies. It never writes
// files itself, installs absent copies, touches edited copies or deletes orphans. Edited
// copies keep the three-way-view action. WT_ADOPT_REFRESH=notice-only keeps the read-only
// notices; PostToolUse keeps its existing action orders without refreshing.
//
// It REUSES install.mjs's own classification (absent / clean / stale / edited /
// symlink / hand-authored) by spawning the real script in --check mode and parsing its
// stdout — never a second, hand-rolled copy of that logic, which would drift from the
// first and then the two could disagree about the same file.
//
// Two locations are checked, unioned per file — the PROJECT rules dir (<cwd>/.claude/rules,
// where adopt writes by default) and the GLOBAL config rules dir
// (CLAUDE_CONFIG_DIR/rules, e.g. ~/.claude/rules) — because adopting globally is a real,
// supported pattern (this machine's own config does exactly that), and checking only the
// project dir would falsely cry "absent" for a rule that IS in force via the global copy.
//
// Behaviour:
//   - everything adopted & current everywhere it's checked → SILENT (no output at all).
//   - some rule file absent everywhere → say so, name the file(s), name the consequence
//     (the methodology's directives are not in force), give the exact fix.
//   - some rule file behind the shipped content everywhere it's found → say which location and
//     order the session to refresh + re-check that exact directory (unless notice-only).
//   - some rule file locally edited (and not clean/current elsewhere) → say which, provide
//     the journal-backed three-way command, and assign arbitration to a session.
//   - ANY internal error → exit 0 silently. A session-start hook that can break session
//     start is not worth its output.
//
// SHIPPED (plugin/bin/): registered on SessionStart in plugin/.claude-plugin/plugin.json,
// alongside the other two SessionStart hooks (same file, same array shape).

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runFailOpenHook } from './lib/fail-open-trace.mjs'
import { invokes } from './lib/command-invocation.mjs'
import { resolveWorkflowToolboxOption } from './lib/plugin-options.mjs'
import { splitFrontmatter } from './lib/frontmatter.mjs'
import { quoteRemedyWord } from './lib/remedy-quote.mjs'
import { isCompactSource } from './lib/session-start-source.mjs'
import { pluginRootState } from './lib/plugin-root-state.mjs'
import { adoptRefreshHost, hiddenAgentCopiesMessage, isOnDemandDir, placementRoots } from './lib/host/adopt-placement.mjs'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const INSTALL_RULES = path.join(HERE, '..', 'skills', 'adopt', 'scripts', 'install.mjs')
const SKILL_NAME = 'workflow-toolbox:adopt'
const VERSION_RE = /installed from workflow-toolbox v(\d+\.\d+\.\d+)/
// These status markers are emitted by the standalone installer in its ONE line per file.
const TRIGGERS_STALE = 'on-demand triggers behind the shipped spec'
const TRIGGERS_UNRESOLVED = 'on-demand triggers unresolved'
const REFRESH_BUDGET_MS = 8_000
const RECHECK_RESERVE_MS = 2_000
const spawnRefreshInstaller = adoptRefreshHost.spawnSync

/** Read the hook's JSON payload from stdin; tolerate empty/malformed input. */
function readInput() {
  try {
    const raw = fs.readFileSync(0, 'utf8')
    return raw ? JSON.parse(raw) : {}
  } catch {
    return {}
  }
}

/** Run the REAL install.mjs in --check mode against one target dir and parse its
 *  per-file status lines (`  <file>: <status>`) into a Map<file, {status, location}>. Never throws —
 *  a missing/failed child (broken install, no such dir handled fine by install-rules
 *  itself) just yields an empty map, which contributes nothing to the merge. */
function checkDir(dir, set = 'rules', locationKind = 'static', project = null, onFailure = () => {}, timeout = 5_000, dependencies = {}) {
  const map = new Map()
  map.orphans = []
  map.complete = false
  const checked = spawnCheck(dir, set, project, onFailure, timeout, dependencies.spawnSync ?? spawnSync)
  if (!checked) return map
  const stdout = checkStdout(checked.response, onFailure)
  for (const line of stdout.split('\n')) parseStatusLine(map, line, dir, locationKind)
  map.complete = checkCompleted(checked)
  return map
}

function checkCompleted(checked) {
  return !checked.response?.error && checked.response?.status === 0 && !checked.response?.signal
}

function spawnCheck(dir, set, project, onFailure, timeout, spawn) {
  try {
    // The installer takes its project on-demand root from its cwd: run it from the hook's project.
    // A project that no longer exists fails the spawn, which reads as nothing checked (silence).
    const response = spawn(process.execPath, [INSTALL_RULES, '--check', '--set', set, '--dir', dir], {
      encoding: 'utf8',
      timeout,
      ...(project ? { cwd: project } : {}),
    })
    return { response }
  } catch {
    onFailure()
    return null
  }
}

function checkStdout(res, onFailure) {
  if (res?.error || res?.status !== 0) onFailure()
  return res && res.stdout ? res.stdout : ''
}

function parseStatusLine(map, line, dir, locationKind) {
  const orphan = /^ {2}(.+\.md): (ORPHAN\b.*)$/i.exec(line)
  if (orphan) {
    map.orphans.push({ file: orphan[1], status: orphan[2], location: dir })
    return
  }
  const m = /^ {2}(\S+\.(?:md|mjs)): (.+)$/.exec(line)
  if (m) {
    let realLocation = path.resolve(dir)
    try {
      realLocation = fs.realpathSync(dir)
    } catch {
      // Missing candidate directories legitimately report ABSENT.
    }
    map.set(m[1], { status: m[2], location: dir, realLocation, locationKind })
  }
}

function mergedFiles(maps) {
  const files = new Set(maps.flatMap((map) => [...map.keys()]))
  return new Map([...files].map((file) => [file, mergeAll(maps, file)]))
}

function stalePhysicalCopies(map, merged) {
  return [...map].filter(([file, finding]) => bucket(finding.status) === 'stale' &&
    !['duplicate', 'misplaced', 'unverified'].includes(merged.get(file)?.bucket))
}

function refreshLocation(map, copies, set, project, started, dependencies) {
  const remaining = REFRESH_BUDGET_MS - RECHECK_RESERVE_MS - (dependencies.now() - started)
  if (remaining <= 0) return { map, refreshed: [] }
  const { location, locationKind } = copies[0][1]
  try {
    const selection = copies.flatMap(([file]) => ['--refresh-file', file])
    const spawn = dependencies.spawnSync ?? spawnRefreshInstaller
    spawn(process.execPath, [INSTALL_RULES, '--set', set, '--install', '--refresh-only', '--dir', location, ...selection], {
      encoding: 'utf8', cwd: project, timeout: remaining,
    })
  } catch {
    // A failed child still needs a check: publication may have preceded a journal failure.
  }
  const checked = checkDir(location, set, locationKind, project, () => {},
    Math.max(1, REFRESH_BUDGET_MS - (dependencies.now() - started)), dependencies)
  if (!checked.size) return { map, refreshed: [] }
  const refreshed = copies.filter(([file]) => /^UP-TO-DATE\b/.test(checked.get(file)?.status ?? ''))
    .map(([file, finding]) => ({ file, ...finding, afterStatus: checked.get(file).status }))
  return { map: overlayRecheck(map, checked), refreshed }
}

function overlayRecheck(prior, checked) {
  // Successful exit alone cannot prove a truncated scan covered the requested inventory.
  if (checked.complete && [...prior.keys()].every((file) => checked.has(file))) return checked
  const combined = new Map([...prior, ...checked])
  combined.orphans = [...(prior.orphans ?? []), ...(checked.orphans ?? [])]
  return combined
}

function refreshSet(maps, set, project, started, refreshed, dependencies) {
  const merged = mergedFiles(maps)
  for (let index = 0; index < maps.length; index++) {
    const copies = stalePhysicalCopies(maps[index], merged)
    if (!copies.length) continue
    const result = refreshLocation(maps[index], copies, set, project, started, dependencies)
    maps[index] = result.map
    refreshed.push(...result.refreshed)
  }
}

function appendRefreshSummary(refreshed, sections) {
  if (!refreshed.length) return
  const physical = uniquePhysicalRefreshes(refreshed)
  const named = physical.map(({ file, location, status, afterStatus }) => {
    const from = versionFromStatus(status) ?? /at v(\d+\.\d+\.\d+)/.exec(status)?.[1]
    const current = /(?:^UP-TO-DATE \(v|content identical to v)(\d+\.\d+\.\d+)/.exec(afterStatus)?.[1]
    return `${file} (${location})${from && current ? ` v${from} -> v${current}` : ''}`
  }).join(', ')
  sections.push(`workflow-toolbox adopt: refreshed ${physical.length} unedited stale ${physical.length === 1 ? 'copy' : 'copies'} at session start through the adopt install path: ${named}; locally edited copies were not touched.`)
}

function uniquePhysicalRefreshes(refreshed) {
  const seen = new Set()
  return refreshed.filter(({ file, realLocation }) => {
    const identity = path.join(realLocation, file)
    if (seen.has(identity)) return false
    seen.add(identity)
    return true
  })
}

function orphanMessages(maps) {
  const seen = new Set()
  const lines = []
  for (const { file, location } of maps.flatMap((map) => map.orphans ?? [])) {
    const target = path.join(location, file)
    let identity = path.resolve(target)
    try { identity = adoptRefreshHost.fs.realpathSync(target) } catch { /* Report the checked path. */ }
    if (seen.has(identity)) continue
    seen.add(identity)
    lines.push(`${file} (${location}): ORPHAN — carries the workflow-toolbox adopt banner but no file of this name is shipped any more (retired or renamed). If it is not a deliberate local variant, remove it: \`rm -- ${quoteRemedyWord(target)}\`. This hook deletes nothing.`)
  }
  return lines
}

/** Classify one install.mjs status string into the bucket this hook cares about.
 *  Unknown/unexpected text is treated as 'ok' — fail toward silence, never a false alarm.
 *
 *  MIGRATION-PENDING (card 1835727457) is the ONE deliberate exception to that fail-open
 *  default: it means "absent at THIS candidate location, but present un-migrated at the
 *  legacy one" — install.mjs's own legacy-fallback only ever fires when checking a `wt/`
 *  dir specifically. Reading it as 'ok' here would let the wt/ check's finding silently
 *  win over a genuinely stale/edited status the SAME file gets from the flat-dir check run
 *  right alongside it (mergeAll treats 'ok' as an unconditional win) — measured: it
 *  swallowed a real STALE finding in this suite's own fixtures before this line existed.
 *  Treating it as 'absent' instead lets the OTHER checked location's real classification
 *  through the merge undisturbed. */
function bucket(status) {
  if (/^MISPLACED/.test(status)) return 'misplaced'
  // The installer HELD its decision: an on-demand copy's head is not confirmed (the engine rejects it, or
  // could not be found or loaded to ask). Neither 'absent' (its remedy, an install, writes nothing here) nor
  // 'misplaced' (the copy may be perfectly placed): its own bucket, never the fail-open 'ok', so a malformed
  // head is loud at every session.
  if (/^ON-DEMAND-UNVERIFIED/.test(status)) return 'unverified'
  if (/^ABSENT/.test(status)) return 'absent'
  if (/^MIGRATION-PENDING/.test(status)) return 'absent'
  // Not present at THIS static location: the rule is served from on-demand storage, whose own check
  // reports it. Read as 'ok' it would count as a second location and raise a false DOUBLE-LOAD.
  if (/^MIGRATED-ON-DEMAND/.test(status)) return 'absent'
  if (/^DUPLICATE/.test(status)) return 'duplicate'
  if (/^STALE/.test(status)) return 'stale'
  if (/^AHEAD(?:\/FORKED)?/.test(status)) return 'ahead'
  if (/^EDITED/.test(status)) return 'edited'
  return 'ok' // UP-TO-DATE, SYMLINK, PRESENT (hand-authored), or anything unrecognized
}

// Best-to-worst: a file counts 'ok' if EITHER checked location says so (it IS in force,
// current, somewhere) — an edited/stale copy in the OTHER location doesn't undo that.
// Otherwise take the least-concerning bucket found: edited (supported, not a problem)
// beats ahead/forked, which beats stale (needs a refresh), then absent.
const RANK = { ok: 0, edited: 1, ahead: 2, stale: 3, absent: 4 }

/** "A file counts ok if ANY checked location says so" — folded across N maps rather than
 *  just two, since the rules set now has a second candidate LOCATION on top of the
 *  pre-existing project-vs-global axis (the pre-migration flat dir AND the new rules/wt/
 *  subfolder, card 1835727457). Four maps in the common case (project flat, project wt,
 *  global flat, global wt). */
function mergeAll(maps, file) {
  const present = maps
    .map((map) => map.get(file))
    .filter((finding) => finding && bucket(finding.status) !== 'absent')
  // Whether this rule loads once, twice or nowhere is unknown until the engine is reachable: say so first.
  const unverified = present.find((finding) => bucket(finding.status) === 'unverified')
  if (unverified) return { bucket: 'unverified', status: unverified.status, location: unverified.location }
  const misplaced = present.filter((finding) => bucket(finding.status) === 'misplaced' &&
    !present.some((other) => other.locationKind === 'static' && other.realLocation === finding.realLocation))
  if (misplaced.length) {
    return { bucket: 'misplaced', status: 'MISPLACED', location: misplaced[0].location,
      locations: [...new Set(present.map((finding) => finding.location))].sort(), findings: misplaced,
      staticFinding: present.find((finding) => finding.locationKind === 'static' && bucket(finding.status) === 'stale') }
  }
  const correctlyPlaced = present.filter((finding) => bucket(finding.status) !== 'misplaced')
  const reportedDuplicate = correctlyPlaced.find((finding) => bucket(finding.status) === 'duplicate')
  if (reportedDuplicate) {
    const extra = /\(also present in ([^)]+)\)/.exec(reportedDuplicate.status)?.[1]
    return {
      bucket: 'duplicate', status: 'DUPLICATE', location: null,
      locations: [...new Set([reportedDuplicate.location, ...(extra ? [path.dirname(extra)] : [])])].sort(),
      findings: correctlyPlaced,
    }
  }
  const staticLocations = new Set(correctlyPlaced.filter((finding) => finding.locationKind === 'static').map((finding) => finding.realLocation))
  const onDemandLocations = new Set(correctlyPlaced.filter((finding) => finding.locationKind === 'on-demand').map((finding) => finding.realLocation))
  if (
    onDemandLocations.size > 1 ||
    (staticLocations.size && onDemandLocations.size && new Set([...staticLocations, ...onDemandLocations]).size > 1)
  ) {
    return {
      bucket: 'duplicate',
      location: null,
      status: 'DUPLICATE',
      locations: [...new Set(correctlyPlaced.map((finding) => finding.location))].sort(),
      findings: correctlyPlaced,
    }
  }
  let best = { bucket: 'absent', location: null, status: 'ABSENT' }
  for (const map of maps) {
    const finding = map.get(file)
    const b = finding ? bucket(finding.status) : 'absent'
    if (b === 'misplaced') continue
    if (b === 'ok') return { bucket: 'ok', location: finding.location, status: finding.status }
    if (RANK[b] < RANK[best.bucket]) {
      best = { bucket: b, location: finding?.location ?? null, status: finding?.status ?? 'ABSENT', locationKind: finding?.locationKind }
    }
  }
  return best
}

function versionFromStatus(status) {
  const match = /installed v(\d+\.\d+\.\d+)/.exec(status)
  return match ? match[1] : null
}

function compareVersions(a, b) {
  const left = a.split('.').map(Number)
  const right = b.split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1
  }
  return 0
}

// Banners are installer-owned metadata. Drop only the recognized banner line and its
// separator before comparing the editable body to the shipped source.
function stripBanner(text) {
  const lines = text.split('\n')
  const bannerIndex = lines.findIndex((line) => VERSION_RE.test(line))
  if (bannerIndex === -1) return text
  lines.splice(bannerIndex, 1)
  if (lines[bannerIndex] === '') lines.splice(bannerIndex, 1)
  const withoutBanner = lines.join('\n')
  const frontmatter = splitFrontmatter(withoutBanner)
  const body = frontmatter.ok && /^on-demand\s*:/m.test(frontmatter.block)
    ? frontmatter.body
    : withoutBanner
  return trimTrailingBlank(trimLeadingNewlines(body))
}

// Linear scans instead of anchored whitespace regexes, which backtrack super-linearly
// on a long whitespace run.
function trimLeadingNewlines(text) {
  let start = 0
  while (start < text.length && (text[start] === '\r' || text[start] === '\n')) start++
  return text.slice(start)
}

function trimTrailingBlank(text) {
  let end = text.length
  while (end > 0 && ' \t\r\n'.includes(text[end - 1])) end--
  return text.slice(0, end)
}

function contentDirection(file, finding, set) {
  if (finding.status.includes(TRIGGERS_STALE) && finding.status.includes('body current')) return TRIGGERS_STALE
  const installedVersion = versionFromStatus(finding.status)
  let currentVersion
  try {
    currentVersion = JSON.parse(fs.readFileSync(path.join(HERE, '..', '.claude-plugin', 'plugin.json'), 'utf8')).version
  } catch {
    return 'differs (direction unknown: content-only comparison)'
  }
  if (installedVersion && typeof currentVersion === 'string') {
    const compared = compareVersions(installedVersion, currentVersion)
    if (compared < 0) return `behind v${currentVersion}`
    if (compared > 0) return `ahead of v${currentVersion}`
  }

  const sourceDir = set === 'agents' ? 'agent-templates' : 'rules'
  try {
    const copy = stripBanner(fs.readFileSync(path.join(finding.location, file), 'utf8'))
    const shipped = trimTrailingBlank(fs.readFileSync(path.join(HERE, '..', sourceDir, file), 'utf8'))
    const copyLines = new Set(copy.split(/\r?\n/))
    const shippedLines = new Set(shipped.split(/\r?\n/))
    const onlyCopy = [...copyLines].some((line) => !shippedLines.has(line))
    const onlyShipped = [...shippedLines].some((line) => !copyLines.has(line))
    if (onlyCopy && !onlyShipped) return `ahead of v${currentVersion}`
    if (onlyShipped && !onlyCopy) return `behind v${currentVersion}`
  } catch {
    // A vanished/unreadable copy is not grounds for a direction claim.
  }
  return `differs from v${currentVersion} (direction unknown: content-only comparison)`
}

const shellQuote = (value) => quoteRemedyWord(value, true)

function installRemedy(installCmd, set, dir, locationKind = 'static', roots = {}) {
  if (set === 'rules' && locationKind === 'static' && isOnDemandDir(dir, roots)) return null
  return `node ${shellQuote(installCmd)} --set ${set} --install --dir ${shellQuote(dir)}`
}

// A hook sees only the directories it scans: it cannot prove any copy disposable
// (a symlink elsewhere may point at it, it may hold the only local edits), so
// every conflict remedy is reconciliation guidance and never a deletion.
const PLACEMENT_CONFLICT = 'Placement conflict: compare the copies, preserve any local edits, ' +
  'confirm whether this rule should load statically or on demand, then reconcile by hand.'

function checkRemedy(installCmd, set, dir) {
  return `node ${shellQuote(installCmd)} --set ${set} --check --dir ${shellQuote(dir)}`
}

function diffRemedy(installCmd, set, file, dir) {
  return `node ${shellQuote(installCmd)} --set ${set} --diff ${shellQuote(file)} --dir ${shellQuote(dir)}`
}

function forceRemedy(installCmd, set, file, dir) {
  return `node ${shellQuote(installCmd)} --set ${set} --install --force --file ${shellQuote(file)} --dir ${shellQuote(dir)}`
}

function triggerRemedy(installCmd, file, dir, flag) {
  return `node ${shellQuote(installCmd)} --set rules --install --${flag}-triggers --file ${shellQuote(file)} --dir ${shellQuote(dir)}`
}

function triggerLines(file, finding, installCmd, event) {
  if (!finding?.location || !finding.status) return []
  if (finding.status.includes(TRIGGERS_STALE)) {
    const body = /^(?:EDITED|AHEAD)/.test(finding.status) || finding.status.includes('body current')
      ? 'keeping the body as it is' : 'leaving body refresh for a separate normal install if needed'
    return [`${file} (${finding.location}): ${TRIGGERS_STALE}; run \`${triggerRemedy(installCmd, file, finding.location, 'refresh')}\` to refresh the trigger head, ${body}.`]
  }
  // Persistent trigger edits, like body edits, are shown at SessionStart, not after every push.
  if (finding.status.includes(TRIGGERS_UNRESOLVED) && event !== 'PostToolUse') {
    return [`${file} (${finding.location}): ${TRIGGERS_UNRESOLVED}; take shipped with \`${triggerRemedy(installCmd, file, finding.location, 'refresh')}\` or keep yours with \`${triggerRemedy(installCmd, file, finding.location, 'keep')}\`.`]
  }
  return []
}

/** Scripts live only in the active config. Compare the rendered shim, never its canonical body. */
function scriptDriftMessage(configDir, project, installCmd, rootState, skipped, dependencies) {
  const dir = path.join(configDir, 'scripts')
  const lines = []
  let failed = false
  const findings = checkDir(dir, 'scripts', 'static', project, () => { failed = true }, 5_000, dependencies)
  if ((failed || !findings.size) && hasAdoptedScripts(dir)) {
    return `workflow-toolbox scripts drift check could not run in ${dir}; restore the installed plugin and re-check with \`${checkRemedy(installCmd, 'scripts', dir)} --fail-on-drift\`.`
  }
  for (const [file, finding] of findings) {
    const status = finding.status
    if (rootState.kind === 'stale' && /^(?:STALE|AHEAD)/.test(status)) {
      skipped.push(`${file} (${dir})`)
      continue
    }
    if (!/^(?:STALE|EDITED|AHEAD|SYMLINK|TARGET-MISSING|PRESENT \(no toolbox banner)/.test(status)) continue
    const check = `${checkRemedy(installCmd, 'scripts', dir)} --fail-on-drift`
    const remedy = scriptDriftRemedy(status, installCmd, dir, file)
    lines.push(`${file} (${dir}): ${status}. ${remedy}; re-check with \`${check}\`.`)
  }
  return lines.join('\n')
}

function scriptDriftRemedy(status, installCmd, dir, file) {
  if (status.startsWith('TARGET-MISSING')) return 'Update or reinstall workflow-toolbox to restore the named canonical target'
  if (status.startsWith('SYMLINK')) return `Preserve the symlink destination, then run \`${installRemedy(installCmd, 'scripts', dir)} --replace-symlinks --file ${shellQuote(file)}\``
  if (status.startsWith('PRESENT')) {
    return `Preserve and move the hand-authored file ${shellQuote(path.join(dir, file))} to a backup first, then run \`${installRemedy(installCmd, 'scripts', dir)}\``
  }
  if (status.startsWith('STALE')) return `Run \`${installRemedy(installCmd, 'scripts', dir)}\``
  return `Compare the rendered shim with \`${diffRemedy(installCmd, 'scripts', file, dir)}\`, then restore it with \`${forceRemedy(installCmd, 'scripts', file, dir)}\``
}

function hasAdoptedScripts(dir) {
  return ['wt-lane.mjs', 'wt-lane-wait.mjs', 'wt-arc-watch.mjs', 'wt-quota-watch.mjs'].some((file) => {
    try { fs.lstatSync(path.join(dir, file)); return true } catch { return false }
  })
}

/** Group one set's findings into the buckets the message builders report; agents never report ABSENT (opt-in). */
function collectBuckets(perFile, set) {
  const buckets = { absent: [], stale: [], ahead: [], edited: [], duplicate: [], misplaced: [], unverified: [] }
  for (const [file, finding] of perFile) {
    if (finding.bucket !== 'ok') buckets[finding.bucket].push({ file, ...finding })
  }
  // ABSENT means opposite things for the two sets. Rules carry the methodology: not having
  // them is a gap worth naming. Agent copies are OPT-IN — a project that never adopted the
  // pilot suite made a choice, and nagging it on every session would be a guard that is
  // always red, which is a guard that gets ignored. For agents, only STALE is a finding.
  if (set !== 'rules') buckets.absent = []
  return buckets
}

const hasFindings = (buckets) => Object.values(buckets).some((items) => items.length)

function buildMessage(perFile, installCmd, remedyDir, set = 'rules', event = 'SessionStart', noticeOnly = false, roots = {}) {
  const buckets = collectBuckets(perFile, set)
  if (!hasFindings(buckets)) return null
  const named = (items) => items.sort((a, b) => a.file.localeCompare(b.file)).map(({ file, location }) => {
    return location ? `${file} (${location})` : file
  }).join(', ')

  const lines = []
  for (const finding of buckets.unverified.sort((a, b) => a.file.localeCompare(b.file))) {
    const why = /^ON-DEMAND-UNVERIFIED \((.*)\)$/.exec(finding.status)?.[1] ?? finding.status
    lines.push(`${finding.file}: ON-DEMAND-UNVERIFIED in ${finding.location}; ${why}. This hook runs nothing.`)
  }
  for (const finding of buckets.misplaced.sort((a, b) => a.file.localeCompare(b.file))) {
    const duplicate = finding.locations.length > 1 ? ` DOUBLE-LOAD from BOTH ${finding.locations.join(' and ')}.` : ''
    lines.push(`${finding.file}: MISPLACED static rule in ${finding.location}.${duplicate} ${PLACEMENT_CONFLICT} This hook proposes no deletion.`)
    if (finding.staticFinding) {
      const install = installRemedy(installCmd, set, finding.staticFinding.location, 'static', roots)
      const action = install
        ? `refresh with \`${install}\` after reconciling the misplaced copy.`
        : 'inspect the aliased directory before refreshing.'
      lines.push(`${finding.file} (${finding.staticFinding.location}): stale static copy; ${action}`)
    }
  }
  for (const finding of buckets.duplicate.sort((a, b) => a.file.localeCompare(b.file))) {
    lines.push(`${finding.file}: DOUBLE-LOAD from BOTH ${finding.locations.join(' and ')}. ${PLACEMENT_CONFLICT} This hook will not choose silently.`)
    for (const locationFinding of finding.findings) lines.push(...triggerLines(finding.file, locationFinding, installCmd, event))
  }
  if (buckets.absent.length) {
    const install = installRemedy(installCmd, set, remedyDir, 'static', roots)
    lines.push(
      `workflow-toolbox rules NOT installed here: ${named(buckets.absent)}. ` +
        `Plugin ${set} never load into a session on their own, so what they carry is ` +
        `NOT in force for these. Fix: run the ${SKILL_NAME} skill ` +
        (install ? `(or \`${install}\`).` : '(choose a static rules directory that does not resolve to rules-on-demand).'),
    )
  }
  for (const finding of buckets.stale.sort((a, b) => a.file.localeCompare(b.file))) {
    const target = finding.location ? finding.file + ' (' + finding.location + ')' : finding.file
    const install = finding.status.includes(TRIGGERS_STALE) && finding.status.includes('body current')
      ? triggerRemedy(installCmd, finding.file, finding.location, 'refresh')
      : installRemedy(installCmd, set, finding.location, finding.locationKind, roots)
    const check = checkRemedy(installCmd, set, finding.location)
    let action = noticeOnly
      ? `NOTICE ONLY: hand this to the session that owns this directory: run \`${install}\`, then ` +
        `\`${check}\`, and report one line. This read-only hook will not run it.`
      : `SESSION ACTION: run \`${install}\` now, then re-check the same directory with ` +
        `\`${check}\`, and report one line. This read-only hook will not run it.`
    if (!install) action = 'Inspect the aliased directory and select a location-correct copy before refreshing.'
    const headNote = finding.status.includes(TRIGGERS_STALE) && !finding.status.includes('body current')
      ? `; ${TRIGGERS_STALE}` : ''
    lines.push(`${target}: ${contentDirection(finding.file, finding, set)}${headNote}. ${action}`)
    if (!finding.status.includes(TRIGGERS_STALE)) lines.push(...triggerLines(finding.file, finding, installCmd, event))
  }
  // "Locally modified" is a SUPPORTED steady state, not an event. Reporting it at session
  // start is informative; reporting it after every push would fire forever on the same
  // unchanged files — and a guard that is always red is a guard that gets ignored, which
  // manufactures the blind spot it exists to close.
  if (buckets.edited.length && event !== 'PostToolUse') {
    const staleHeads = buckets.edited.filter((finding) => finding.status.includes(TRIGGERS_STALE))
    const ordinary = buckets.edited.filter((finding) => !finding.status.includes(TRIGGERS_STALE))
    if (ordinary.length) lines.push(`Locally modified (supported, left untouched by any refresh): ${named(ordinary)}.`)
    if (staleHeads.length) lines.push(`Locally modified (body edit is left untouched; trigger head will be refreshed by --install): ${named(staleHeads)}.`)
    for (const finding of buckets.edited.sort((a, b) => a.file.localeCompare(b.file))) {
      const diff = diffRemedy(installCmd, set, finding.file, finding.location)
      const force = forceRemedy(installCmd, set, finding.file, finding.location)
      lines.push(
        noticeOnly
          ? `NOTICE ONLY: hand this arbitration to the session that owns this directory; it must run \`${diff}\`, ` +
            `then either take the shipped text with \`${force}\` or keep the edit and open a card against the shipped rule.`
          : `SESSION ACTION: arbitrate the local edit with \`${diff}\`; then either take the shipped text ` +
            `with \`${force}\` or keep the edit and open a card against the shipped rule.`,
      )
    }
  }
  for (const finding of buckets.edited) lines.push(...triggerLines(finding.file, finding, installCmd, event))
  for (const finding of buckets.ahead.sort((a, b) => a.file.localeCompare(b.file))) {
    const target = finding.location ? finding.file + ' (' + finding.location + ')' : finding.file
    const diff = diffRemedy(installCmd, set, finding.file, finding.location)
    lines.push(`${target}: ${contentDirection(finding.file, finding, set)}. ` +
      (noticeOnly
        ? `NOTICE ONLY: hand this arbitration to the session that owns this directory; start with \`${diff}\`.`
        : `SESSION ACTION: arbitrate this fork; start with \`${diff}\`.`))
    lines.push(...triggerLines(finding.file, finding, installCmd, event))
  }
  return lines.length ? lines.join('\n') : null
}

// This hook fires on a `git push`-shaped COMMAND, not a confirmed push outcome; for Bash
// PostToolUse does not tell us whether the push landed or was refused. Narrow on purpose:
// every OTHER Bash command must cost nothing, or a guard that runs on each call becomes
// a guard someone turns off.
/** True when `command` INVOKES git push — not when the words merely appear in a heredoc body
 *  or a quoted string (a card description written with `cat <<'EOF'` that mentions "git push"
 *  is not a push; measured 2026-09-05, three firings on one afternoon of card writing). Only
 *  text at a command position counts: the start, or right after `&&`, `||`, `;`, `|`, `(`,
 *  `{`, `$(`, a newline, or `sudo`/`env VAR=…` prefixes. Exported for the selftest. */
export function looksLikePush(command) {
  return invokes(command, /^git\s+(?:-C\s+\S+\s+)?push\b/)
}

/** Which event are we serving, and should we do anything at all? Returns the event name
 *  to echo back, or null to stay silent. */
function resolveEvent(input) {
  const event = typeof input.hook_event_name === 'string' ? input.hook_event_name : 'SessionStart'
  if (event !== 'PostToolUse') return event
  // PostToolUse fires for every Bash call; only a push can have created the drift.
  if (input.tool_name !== 'Bash') return null
  const command = input?.tool_input?.command
  return looksLikePush(command) ? event : null
}

function addSetUpdates(maps, set, context) {
  const { root, event, explicitSessionStart, noticeOnly, rootState, started, sections, refreshed, dependencies } = context
  if (event !== 'SessionStart' || rootState.kind === 'stale') return
  if (explicitSessionStart && !noticeOnly) refreshSet(maps, set, root, started, refreshed, dependencies)
  sections.push(...orphanMessages(maps))
}

function versionFilteredFindings(maps, rootState, skipped) {
  const files = new Set(maps.flatMap((map) => [...map.keys()]))
  const perFile = new Map()
  for (const file of files) {
    const finding = mergeAll(maps, file)
    if (rootState.kind === 'stale' && (finding.bucket === 'stale' || finding.bucket === 'ahead')) {
      skipped.push(finding.location ? `${file} (${finding.location})` : file)
    } else perFile.set(file, finding)
  }
  return perFile
}

function appendAdoptionSections(context) {
  const { sets, root, configDir, roots, event, noticeOnly, rootState, sections, skipped, dependencies } = context
  for (const { set, subdirs } of sets) {
    const maps = []
    for (const subdir of subdirs) {
      const locationKind = subdir === 'rules-on-demand' ? 'on-demand' : 'static'
      maps.push(checkDir(path.join(root, '.claude', subdir), set, locationKind, root, undefined, undefined, dependencies))
      maps.push(checkDir(path.join(configDir, subdir), set, locationKind, root, undefined, undefined, dependencies))
    }
    if (maps.every((m) => m.size === 0)) continue
    addSetUpdates(maps, set, context)
    const perFile = versionFilteredFindings(maps, rootState, skipped)
    const nestedRulesDir = path.join(root, '.claude', 'rules', 'wt')
    let remedyDir = path.join(root, '.claude', subdirs[subdirs.length - 1])
    if (set === 'rules') remedyDir = isOnDemandDir(nestedRulesDir, roots) ? path.dirname(nestedRulesDir) : nestedRulesDir
    const built = buildMessage(perFile, INSTALL_RULES, remedyDir, set, event, noticeOnly, roots)
    if (built) sections.push(built)
  }
}

function hookProjectRoot(input) {
  return typeof input.cwd === 'string' && input.cwd ? input.cwd : null
}

function hookInput(suppliedInput) {
  return suppliedInput === undefined ? readInput() : suppliedInput
}

export function main({ input: suppliedInput, spawnSync: spawn, now = () => Date.now() } = {}) {
  const started = now()
  const input = hookInput(suppliedInput)
  const dependencies = { spawnSync: spawn, now }
  if (typeof input?.agent_id === 'string' && input.agent_id) return
  const event = resolveEvent(input)
  if (!event) return
  // Adopted-copy drift does not change across a compaction: the session start already reported it.
  if (isCompactSource(input)) return

  const root = hookProjectRoot(input)
  if (!root) return // no cwd in payload → can't locate the project; stay silent
  const rootState = pluginRootState({ ownRoot: path.join(HERE, '..'), projectDir: root, event })

  const configDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')
  const roots = placementRoots({ project: root, config: configDir })
  const noticeOnly = resolveWorkflowToolboxOption('adopt_refresh').value === 'notice-only'

  // BOTH managed sets, not just rules. An agent definition goes stale exactly the same way a
  // rule does — a shipped fix lands, the adopted copy keeps the old text — and the project
  // copies are the ones that WIN over the plugin's own types, so a stale agent copy keeps
  // winning silently. Checking only rules left that half unguarded, which was noticed the day
  // this hook shipped, by a commit that changed agent definitions and drew no warning at all.
  //
  // `subdirs` (plural) for the rules set: TWO candidate locations during the flat-root →
  // rules/wt/ migration (card 1835727457) — the pre-migration flat dir AND the new default.
  // Checking only the new location would read a perfectly healthy, simply-not-yet-migrated
  // project as "rules NOT installed here" — a false alarm on a project that adopted correctly
  // and just hasn't run the migration. Checking only the flat dir would miss a project that
  // HAS migrated. Union of both, same "ok wins" rule already used for project-vs-global.
  const SETS = [
    { set: 'rules', subdirs: ['rules', path.join('rules', 'wt'), 'rules-on-demand'] },
    { set: 'agents', subdirs: ['agents'] },
  ]

  emitAdoptionOutput({ sets: SETS, root, configDir, roots, event, explicitSessionStart: input.hook_event_name === 'SessionStart', noticeOnly, rootState, started, dependencies })
}

function emitAdoptionOutput(context) {
  const { configDir, root, rootState, event, dependencies } = context
  const sections = []
  const skipped = []
  const refreshed = []
  appendAdoptionSections({ ...context, sections, skipped, refreshed })
  appendRefreshSummary(refreshed, sections)
  // A project copy that is itself up to date, or edited on purpose, is "ok" above and still hides the profile's.
  if (event === 'SessionStart') sections.push(hiddenAgentCopiesMessage({ cwd: root, configDir }))

  const scriptsMessage = scriptDriftMessage(configDir, root, INSTALL_RULES, rootState, skipped, dependencies)
  if (scriptsMessage) sections.push(scriptsMessage)
  if (skipped.length) sections.push(`Comparison skipped for ${skipped.sort().join(', ')}: this session runs v${rootState.runningVersion} from ${rootState.runningRoot} while v${rootState.installedVersion} is installed at ${rootState.installedRoot}; a comparison against the running version is not reliable until /reload-plugins or a restart loads the installed one.`)
  const message = sections.filter(Boolean).join('\n')
  if (!message) return // everything adopted & current somewhere → silent

  // After a push attempt, the reader needs to know WHY they are being told now: a
  // `git push`-shaped command just ran, but this Bash PostToolUse hook cannot confirm
  // whether it landed. Without that line the same text reads as a stale session-start
  // notice and gets skipped.
  const preface =
    event === 'PostToolUse'
      ? 'A `git push` command just ran; this Bash PostToolUse hook cannot tell whether it ' +
        'landed. If the adopted rule copies are behind, that gap is real either way. A ' +
        'shipped rule that is not adopted is INERT — it is on disk, it can be read and ' +
        'quoted, and it governs nothing. Refresh before relying on it:\n'
      : ''

  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: event,
        additionalContext: preface + message,
      },
    }),
  )
}

// Run only when executed as a hook, not when imported by the selftest.
import { isInvokedDirectly } from './lib/host/entry-guard.mjs'
if (isInvokedDirectly(import.meta.url)) {
  runFailOpenHook('wt-adopt-check-hook.mjs', main)
}
