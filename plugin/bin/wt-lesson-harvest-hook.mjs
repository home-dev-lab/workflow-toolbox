#!/usr/bin/env node
// Stop hook: surfaces the reusable lessons a closure report carries, at the moment the report
// appears, without anyone having to remember to look.
//
// WHY A HOOK AND NOT THE SKILL. The extraction already exists as
// `skills/lesson-harvest/scripts/harvest-lessons.mjs`, and a rule already names it and says when to
// run it. Neither fires. Measured on this machine: 0 skill invocations out of 37 came from
// description matching alone, and the rule that names the script records its own failure rate —
// eight reports carrying three to six lessons each, three harvested by hand, the rest never read
// again. A must-happen-every-time behaviour was sitting at the rung reserved for facts you look up
// when you already suspect them.
//
// The trigger is what makes this hook-shaped rather than another instruction: a report file exists
// and it is newer than the last time this ran. No judgment, so no guard that fires on correct work.
//
// ⚠ IT ONLY SURFACES. It never writes to a knowledge base — that stays with the single session
// that integrates the card, which is the constraint the harvester itself was built around. This
// hook moves the lessons in front of a reader; deciding what becomes a durable note, under what
// name, deduplicated against what already exists, is judgment it must not simulate.
//
// ⚠ HONEST SCOPE, and the uncovered half is the larger one. This covers lessons that reached a
// REPORT. A correction that arrives mid-conversation has no report to harvest, and three of the
// most useful facts of one measured night belonged to no card at all. The existence of this hook
// must not be read as full coverage of self-improvement.
//
// Configuration, all optional:
//   WT_LESSON_HARVEST_DIRS   colon-separated report directories (default: the conventional ones)
//   WT_LESSON_HARVEST_STATE  state file path (default: under the shared wt state root)
//   WT_LESSON_HARVEST_OFF    any non-empty value disables it entirely

import { readFileSync, existsSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { pluginName, resolvePluginDataDir } from './lib/plugin-data-dir.mjs'
import { homedir } from 'node:os'
import path from 'node:path'
import { harvest as harvestMarkdown } from '../skills/lesson-harvest/scripts/harvest-lessons.mjs'
import { loadScanState } from './lib/host/stop-scan-files.mjs'
import { projectScan, mergeShownReports, lessonNotice } from './lib/stop-scan.mjs'
import { naturalExit } from './lib/natural-exit.mjs'
import { readHookPayload } from './lib/host/read-hook-payload.mjs'

// A hook that throws is a hook that breaks the turn it was meant to help. Every failure below
// exits 0 in silence: this is an advisory, and an advisory that can break a session is not worth
// having. The cost of that choice is stated rather than hidden — a broken harvester goes unnoticed
// here, which is why the skill remains invocable by hand.
// ⚠ The default list is a CONVENTION, not a discovery. A project whose reports live elsewhere gets
// silence — which is indistinguishable from "no lessons", the exact ambiguity this file exists to
// remove one level up. So the banner on first run names where it looked; see below.
function conventionalDirs(dir) {
  return [path.join(dir, '.claude', 'reports'), path.join(dir, '.claude', 'pilots')]
}

function resolveDefaultDirs(start) {
  let ancestor = String(start)
  while (true) {
    const candidates = conventionalDirs(ancestor)
    if (candidates.some((dir) => existsSync(dir))) return { dirs: candidates, ancestor }
    const parent = path.dirname(ancestor)
    if (parent === ancestor) break
    ancestor = parent
  }
  return { dirs: conventionalDirs(start), ancestor: '' }
}

function scanSettings(cwd) {
const dirs = (process.env.WT_LESSON_HARVEST_DIRS || '').split(path.delimiter).filter(Boolean)
const resolvedDefaults = dirs.length ? null : resolveDefaultDirs(cwd)
const searchDirs = dirs.length ? dirs : resolvedDefaults.dirs

const stateDir = process.env.WT_LESSON_HARVEST_STATE
  ? path.dirname(process.env.WT_LESSON_HARVEST_STATE)
  : resolvePluginDataDir({ fallback: path.join(process.env.XDG_STATE_HOME || path.join(homedir(), '.local', 'state'), 'wt-lesson-harvest'), pluginName: pluginName() }).dir
const statePath = process.env.WT_LESSON_HARVEST_STATE || resolveStatePath(cwd, resolvedDefaults?.ancestor, stateDir)
return { statePath, searchDirs }
}

function stateFileName(dir) {
  const value = String(dir || 'unknown')
  const readable = value.replace(/[^A-Za-z0-9]/g, '-').slice(0, 120)
  const hash = createHash('sha1').update(value).digest('hex').slice(0, 12)
  return `${readable}-${hash}.json`
}

function resolveStatePath(start, coldStartAncestor, stateDir) {
  let ancestor = String(start)
  while (true) {
    const candidate = path.join(stateDir, stateFileName(ancestor))
    if (existsSync(candidate)) return candidate
    const parent = path.dirname(ancestor)
    if (parent === ancestor) break
    ancestor = parent
  }
  return path.join(stateDir, stateFileName(coldStartAncestor || start))
}

function loadSeen(statePath) {
  const parsed = loadScanState(statePath)
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
}


// Bounded: a report tree grows without limit, and a hook that walks an unbounded tree at every turn
// end pays that cost forever. Depth 3 covers <dir>/<wave>/<report>.md, which is the shape in use.
function harvest(file) {
  try {
    return harvestMarkdown(readFileSync(file, 'utf8'))
  } catch {
    // Exit 2 (no section at all) and exit 1 (unreadable) both land here. Both stay SILENT by
    // design: a markdown file with no lessons section is the overwhelming majority of what this
    // walk sees, and a hook that spoke about each one would be switched off within a day, taking
    // its real case with it.
    return null
  }
}

function reportFingerprint(file) {
  try {
    const lines = readFileSync(file, 'utf8').split(/\r?\n/)
    const fingerprinted = []
    let inHarvestRecord = false
    for (const line of lines) {
      if (/^##\s+Lesson harvest record\s*$/i.test(line)) {
        inHarvestRecord = true
        continue
      }
      if (inHarvestRecord && /^##\s+\S/.test(line)) inHarvestRecord = false
      if (!inHarvestRecord) fingerprinted.push(line)
    }
    return createHash('sha256').update(fingerprinted.join('\n')).digest('hex')
  } catch {
    return null
  }
}

function examineReport(file, seen, examined, fresh) {
    let mtime
    try {
      mtime = statSync(file).mtimeMs
    } catch {
      return
    }
    const previous = examined[file] ?? seen[file]
    if (unchangedReport(previous, mtime)) return
    const fingerprint = reportFingerprint(file)
    if (fingerprint && previous?.fingerprint === fingerprint) {
      examined[file] = { mtime, fingerprint }
      return
    }
    const result = harvest(file)
    // Record every file examined, not only the ones that yielded lessons — otherwise a report
    // without lessons is re-harvested at every single turn end, forever.
    examined[file] = fingerprint ? { mtime, fingerprint } : mtime
    if (hasLessonItems(result)) {
      fresh.push({ file, count: result.items.length })
    }
}

function unchangedReport(previous, mtime) {
  return previous === mtime || previous?.mtime === mtime
}

function hasLessonItems(result) {
  return result?.hasLessons && Array.isArray(result.items) && result.items.length
}

function main(input) {
if (process.env.WT_LESSON_HARVEST_OFF) return
if (input === null) return
if (typeof input?.agent_id === 'string' && input.agent_id) return
const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd()
const { statePath, searchDirs } = scanSettings(cwd)
const seen = loadSeen(statePath)
const examined = {}
const fresh = []
const sessionKey = createHash('sha256').update(String(input.session_id || 'default')).digest('hex').slice(0, 16)
const scanPath = `${statePath}.scan`
const discovery = projectScan(scanPath, { roots: searchDirs, depth: 3,
  visit: (file, entry) => { if (entry.file && entry.name.endsWith('.md')) examineReport(file, seen, examined, fresh) },
})
mergeShownReports(statePath, examined)

if (!lessonNotice({ complete: discovery.complete, fresh: fresh.length > 0,
  session: sessionKey, file: `${statePath}.notices` })) return
emitLessons(fresh, discovery)
}

// ⚠ It names the reports and their counts, NOT the lessons themselves. A Stop hook's output is
// visible to the human as well as the model, and injecting several verbatim lessons at every turn
// end would be heavy enough to become the thing people want silenced. The path is the actionable
// part: whoever integrates the card opens it.
function emitLessons(fresh, discovery) {
const lines = fresh.map((f) => `  ${f.count} lesson(s) — ${f.file}`).join('\n')
const context = (fresh.length
  ? `[for Claude, not the user] Unharvested lessons in ${fresh.length} closure report(s):\n${lines}\n` +
    'Read them and decide what becomes a durable note — this hook only surfaces; it never writes to the knowledge base.'
  : '[for Claude, not the user] Lesson discovery is unknown — scan bounded out; continuing next turn.') +
  (!discovery.complete && fresh.length ? '\nLesson discovery is unknown — scan bounded out; continuing next turn.' : '')

process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: 'Stop', additionalContext: context } })}\n`)
}
const input = await readHookPayload(process.stdin)
main(input)
naturalExit(0, process.stdin)
