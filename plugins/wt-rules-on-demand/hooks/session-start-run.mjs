// The SessionStart command's work. Its process surfaces come in through `io` (environment, stdout writer, working
// directory, clock, spawn); the entry, session-start.mjs, reads stdin and hands in the real ones. EXIT marks the points
// where the command exits at once (process.exit(0)) instead of returning.
import { readdir, readFile, mkdir, writeFile, stat, rm, realpath } from 'node:fs/promises';
import { basename, delimiter, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ruleDirectories, configDirectory, projectRuleRoots, sameDirectory } from '../paths.js';
import { linkedWorktree } from '../scripts/worktree-node.mjs';
import { assertSafeDataDir, qualityDataDir } from '../scripts/rule-lifecycle-lib.mjs';
import { atomicLatest } from '../scripts/quality-check.mjs';
import { launchQuality } from '../scripts/launch-quality.mjs';
import { retainArchives } from '../scripts/archive-retention.mjs';
import { discoverFiles } from '../scripts/discover-files.mjs';
import { sameRule, ruleBody } from '../duplicate-rule.js';
import { revertNotificationLine, dailyRollbackLines } from './revert-notifications.mjs';
import { parseAgentTypes } from './agent-types.js';
import { parsePreserveRules, preserveStartLine } from '../scripts/preserve-list.mjs';

export const EXIT = 'exit';
const HOUR = 3600000;

const clockNow = (io) => (io.env.WT_ROD_NOW ? Date.parse(io.env.WT_ROD_NOW) : io.now());

function announceTypes(io, engineEnabled) {
  const noRefuseTypes = engineEnabled ? parseAgentTypes(io.env.WT_ROD_NO_REFUSE_AGENT_TYPES) : [];
  if (noRefuseTypes.length) io.write(`wt-rules-on-demand: rules served after the act for: ${noRefuseTypes.join(', ')}\n`);
  const preserveLine = engineEnabled ? preserveStartLine(parsePreserveRules(io.env.WT_ROD_PRESERVE_RULES)) : '';
  if (preserveLine) io.write(`${preserveLine}\n`);
}

// Archive retention runs for every session-start source (startup, resume, clear, compact): Function Hooks cannot delete,
// so this is the only place the archive directory is bounded. Everything after it is startup-only.
async function sweepArchives(io) {
  const archiveConfig = configDirectory(io.env);
  if (!archiveConfig) return;
  try { await retainArchives(await assertSafeDataDir(qualityDataDir(archiveConfig, {})), { now: io.now() }); }
  catch (error) {
    const message = String(error?.message ?? error).replace(/[\r\n]+/g, ' ');
    io.write(`wt-rules-on-demand: archive retention failed: ${message}\n`);
  }
}

const prefixName = (item) => `${basename(String(item?.path ?? 'unknown'))} (${item?.chars})`;
function prefixTotals(prefix, item) {
  const loaded = item?.loadedChars > item?.totalChars ? `; ${item.loadedChars} chars loaded` : '';
  return `${item?.totalChars} chars in ${item?.fileCount} files (limit ${item?.totalLimit ?? prefix.limit})${loaded}`;
}
const prefixWhere = (item, own, stale) => `${item?.configDir} at ${item?.root}${item === own ? '' : " (no measurement for this session's directory)"}${stale ? ' (stale)' : ''}`;

// The session's own check first (its config dir, the deepest measured root containing cwd); else the worst one.
function ownCheck(checks, config, cwd) {
  const inside = (root) => typeof root === 'string' && (cwd === resolve(root) || cwd.startsWith(resolve(root).replace(/[\\/]$/, '') + sep));
  return checks.filter((item) => typeof item.configDir === 'string' && resolve(item.configDir) === resolve(config) && inside(item.root))
    .sort((a, b) => resolve(b.root).length - resolve(a.root).length)[0];
}
const isStale = (prefix, now) => !prefix.finishedAt || !Number.isFinite(Date.parse(prefix.finishedAt)) || now - Date.parse(prefix.finishedAt) > 36 * HOUR;

function sizedDetail({ prefix, check, own, status, stale, file }) {
  const largest = (check?.largest ?? []).filter(Boolean).map(prefixName).join(', ');
  const big = (check?.files ?? []).filter((item) => item?.overFileLimit).map(prefixName).join(', ');
  const bigText = big ? `; over the per-file limit: ${big}` : '';
  const largestText = largest ? `; largest: ${largest}` : '';
  return `${status === 'over' ? 'over' : 'near'} the limit: ${prefixTotals(prefix, check)}${bigText}${largestText}; ${prefixWhere(check, own, stale)}; ${file}`;
}

function prefixDetail(found) {
  const { prefix, check, status, stale, sized, file } = found;
  if (sized) return sizedDetail(found);
  if (stale) return `last measured ${prefix.finishedAt}, stale; ${file}`;
  if (status === 'error') return `measurement failed: ${prefix.error}; ${file}`;
  if (status === 'unknown') return `measurement incomplete: ${check?.errors?.[0] ?? prefix.error ?? 'unknown read error'}; ${file}`;
  return undefined;
}

// The session's own prefix may be fine while another project or profile is over or unmeasured: say so too.
function overElsewhere(io, { prefix, checks, own, status, stale, file }) {
  const worst = checks[0];
  if (own && prefix.status === 'over' && status !== 'over' && worst)
    io.write(`rules-on-demand: static instruction prefix over the limit elsewhere: ${prefixTotals(prefix, worst)}; ${worst.configDir} at ${worst.root}${stale ? ' (stale)' : ''}; ${file}\n`);
}
function incompleteElsewhere(io, { prefix, checks, own, status, stale, file }) {
  const incomplete = checks.find((item) => item.status === 'unknown');
  if (own && status !== 'unknown' && incomplete && ['over', 'unknown'].includes(prefix.status) && !stale)
    io.write(`rules-on-demand: static instruction prefix measurement incomplete elsewhere: ${incomplete.errors?.[0] ?? 'unknown read error'}; ${incomplete.configDir} at ${incomplete.root}; ${file}\n`);
}

function prefixLines(io, { prefix, cwd, config, now, file }) {
  const checks = (prefix.checks ?? []).filter((item) => item && typeof item === 'object');
  const own = ownCheck(checks, config, cwd);
  const check = own ?? checks[0];
  const status = own?.status ?? prefix.status;
  const stale = isStale(prefix, now);
  const sized = ['over', 'warn'].includes(status) && (!stale || status === 'over');
  const detail = prefixDetail({ prefix, check, own, status, stale, sized, file });
  if (detail) io.write(`rules-on-demand: static instruction prefix${sized ? ' ' : ': '}${detail}\n`);
  const found = { prefix, checks, own, status, stale, file };
  overElsewhere(io, found);
  incompleteElsewhere(io, found);
}

async function reportStaticPrefix(io, cwd, config) {
  const dir = qualityDataDir(config, {});
  const file = join(dir, 'static-prefix-latest.json');
  const now = clockNow(io);
  let prefix;
  try { prefix = JSON.parse(await readFile(file, 'utf8')); } catch { /* No measurement yet. */ }
  if (prefix) {
    try { prefixLines(io, { prefix, cwd, config, now, file }); }
    catch (error) { io.write(`rules-on-demand: static instruction prefix: unreadable record (${error.message}); ${file}\n`); }
    return;
  }
  try { await stat(join(dir, 'daily-rollback-latest.json')); io.write(`rules-on-demand: static instruction prefix: not measured by the last nightly run; ${dir}\n`); }
  catch { /* No nightly report. */ }
}

async function projectRootsOf(cwd, config, worktree) {
  const configReal = await realpath(resolve(config)).catch(() => resolve(config));
  const projectRoots = [];
  for (const dir of projectRuleRoots(cwd, { configDir: resolve(config), ...worktree })) {
    const real = await realpath(join(dir, '.claude')).catch(() => null);
    if (real !== null && !sameDirectory(real, configReal)) projectRoots.push(dir);
  }
  return projectRoots;
}

// The linked worktree holding `start`, read from git's own files by the plan shared with the hook (paths.js
// worktreePlan); this command only fulfils its stat/read requests. Never spawns git; unknown is said, never guessed.
// User first, then project directories root first: per name the last copy is the nearest, and the one served.
async function ruleCopies(io, cwd, config, paths) {
  const worktree = await linkedWorktree(cwd);
  if (worktree.unknown) io.write(`wt-rules-on-demand: nested-worktree check unknown: ${worktree.unknown}\n`);
  const projectRoots = await projectRootsOf(cwd, config, worktree);
  const dangling = [];
  const copies = [...await discoverFiles(paths.user, { dangling })];
  for (const dir of projectRoots) for (const copy of await discoverFiles(ruleDirectories(dir, config).project, { dangling })) copies.push(copy);
  const demand = [...new Map(copies.map(([name, path]) => [name, path])).entries()];
  const staticFiles = (await Promise.all([...projectRoots.map((dir) => ruleDirectories(dir, config).projectStatic), paths.userStatic].map((root) => discoverFiles(root, { recursive: true, dangling })))).flat();
  for (const path of dangling) io.write(`wt-rules-on-demand: dangling symlink ${path}\n`);
  return { copies, demand, staticFiles };
}

async function shadowLines(io, copies, name, path) {
  for (const [outerName, outerPath] of copies) if (outerName === name && outerPath !== path) {
    const outer = await readFile(outerPath, 'utf8').catch(() => null);
    if (outer !== null && ruleBody(outer, true) !== ruleBody(await readFile(path, 'utf8'), true)) io.write(`shadowed: ${outerPath} by ${path}\n`);
  }
}

async function staticLines(io, staticFiles, name, path, suppressed) {
  for (const [staticName, staticPath] of staticFiles) if (name === staticName) {
    const equal = sameRule(await readFile(staticPath, 'utf8'), await readFile(path, 'utf8'));
    if (equal) suppressed.add(path);
    io.write(equal ? `loaded twice: ${staticPath} and ${path}; the on-demand copy is not served\n` : `same name, different rule: ${staticPath} and ${path}\n`);
  }
}

async function duplicateLines(io, { copies, demand, staticFiles }) {
  const suppressed = new Set();
  for (const [name, path] of demand) {
    await shadowLines(io, copies, name, path);
    await staticLines(io, staticFiles, name, path, suppressed);
  }
  return suppressed;
}

function unservedLine(io, demand, suppressed) {
  const unserved = demand.filter(([, path]) => !suppressed.has(path)).length;
  if (unserved) io.write(`wt-rules-on-demand: engine disabled; ${unserved} on-demand rules are neither static nor served. Enable wt-rules-on-demand userConfig enabled=true.\n`);
}

// Watchdog lives in a separate process because SessionStart must return promptly.
function launch(io, args, latestPath) {
  const startedAt = io.now();
  launchQuality({ spawn: io.spawn, executable: process.execPath, args,
    watchdogArgs: (pid) => [fileURLToPath(new URL('../scripts/quality-watchdog.mjs', import.meta.url)), String(pid), latestPath, String(startedAt)],
    env: { ...io.env, WT_ROD_DAILY: '1' }, latestPath, publish: atomicLatest, now: io.now });
}

const configDirs = (io, config) => io.env.WT_ROD_CONFIG_DIRS?.split(delimiter).filter(Boolean) ?? [config];

async function startQuality(io, { cwd, config, now, dataDir, stamp, latestPath }) {
  await mkdir(dataDir, { recursive: true });
  for (const name of await readdir(dataDir)) if (/^run-started-\d{4}-\d\d-\d\d$/.test(name) && now - Date.parse(name.slice(12)) > 7 * 86400000) await rm(join(dataDir, name), { force: true });
  try {
    await writeFile(stamp, new Date(now).toISOString(), { flag: 'wx' });
    const script = io.env.WT_ROD_QUALITY_SCRIPT || fileURLToPath(new URL(io.env.WT_ROD_REAL_REVERT === '1' ? '../scripts/daily-rollback.mjs' : '../scripts/quality-check.mjs', import.meta.url));
    const profiles = configDirs(io, config);
    const args = [script, '--project', cwd, ...profiles.flatMap((dir) => ['--config-dir', dir]), '--data-dir', dataDir];
    if (io.env.WT_ROD_QUALITY_SPAWN === '0') await writeFile(join(dataDir, 'spawn-record.json'), JSON.stringify({ script, args }));
    else launch(io, args, latestPath);
  } catch (error) { if (error.code !== 'EEXIST') await atomicLatest(latestPath, { ok: false, finishedAt: new Date(io.now()).toISOString(), error: `start: ${error.message}` }); }
}

function rollbackWarnings(io, latest, latestPath) {
  const warnings = latest.rollback?.filter((item) => ['would revert', 'attention'].includes(item.action)) ?? [];
  if (!warnings.length) return;
  const suffix = `; ${latestPath}; nothing was reverted.`;
  let line = 'rules-on-demand quality (dry run): ';
  let shown = 0;
  for (const item of warnings) {
    const clause = `${item.scope} ${item.rule} (${item.action}: ${String(item.reason ?? '').slice(0, 80)})`;
    if (line.length + clause.length + suffix.length + 20 > 400) break;
    line += `${shown ? ', ' : ''}${clause}`;
    shown++;
  }
  if (shown < warnings.length) line += `, +${warnings.length - shown} more`;
  io.write(`${line}${suffix}\n`);
}

const coverageCause = (coverage) => coverage.unknownMigrationDates?.[0] ?? coverage.gitErrors?.[0] ?? coverage.unownedProjectsDirs?.[0] ?? coverage.missingProjectsDirs?.[0]
  ?? (coverage.malformedLedgerLines ? `${coverage.malformedLedgerLines} malformed ledger lines` : null);

function coverageLine(io, latest, latestPath) {
  const coverage = latest.coverage ?? {};
  const cause = coverageCause(coverage);
  const detail = cause ? `: ${cause}` : '';
  io.write(`rules-on-demand quality: ${coverage.applicableSamples === 0 ? 'too few applicable samples' : 'coverage incomplete'}${detail}; ${latestPath}\n`);
}

async function okLines(io, { cwd, config, paths, latest, latestPath }) {
  const profiles = configDirs(io, config);
  const checked = new Set(await Promise.all((latest.scopes ?? []).map((scope) => realpath(scope.rulesDir).catch(() => resolve(scope.rulesDir)))));
  const missing = [];
  for (const dir of [...profiles.map((profile) => ruleDirectories(cwd, profile).user), paths.project]) {
    if ((await discoverFiles(dir)).length && !checked.has(await realpath(dir).catch(() => resolve(dir)))) missing.push(dir);
  }
  if (latest.scopes && missing.length) io.write(`rules-on-demand quality: scopes not checked: ${missing.join(', ')}; ${latestPath}\n`);
  rollbackWarnings(io, latest, latestPath);
  if (latest.complete === false) coverageLine(io, latest, latestPath);
}

async function refusedDataDir(io, dataDir) {
  try { await assertSafeDataDir(dataDir); return false; } catch (error) {
    const label = error.code === 'UNSAFE_DATA_DIR' ? 'refused data directory' : 'error ' + (error.constructor?.name ?? 'Error') + ' at';
    io.write(`rules-on-demand quality: ${label} ${dataDir}: ${error.message}; no check started\n`);
    return true;
  }
}

async function readLatest(latestPath) {
  let latest;
  try { latest = JSON.parse(await readFile(latestPath, 'utf8')); } catch { /* No previous report yet. */ }
  return latest;
}
const dueToStart = (now, lastReport, lastStarted) => (!lastReport || now - lastReport >= 24 * HOUR) && !lastStarted;

function staleLine(io, latest, latestPath) {
  const errorDetail = latest?.error ? ` (${latest.error})` : '';
  io.write(`rules-on-demand quality: last successful check ${latest?.finishedAt ?? 'never'}; stale or failed${errorDetail}; ${latestPath}\n`);
}

async function reportLines(io, found) {
  const { latest, lastReport, now, latestPath } = found;
  if (!latest || !latest.ok || now - lastReport >= 36 * HOUR) staleLine(io, latest, latestPath);
  else if (latest?.ok) await okLines(io, found);
}

async function qualityLines(io, { cwd, config, paths }) {
  const now = clockNow(io);
  const dataDir = resolve(io.env.WT_ROD_QUALITY_DATA || qualityDataDir(config, io.env));
  if (await refusedDataDir(io, dataDir)) return EXIT;
  const latestPath = join(dataDir, 'latest.json');
  const latest = await readLatest(latestPath);
  const stamp = join(dataDir, `run-started-${new Date(now).toISOString().slice(0, 10)}`);
  const lastStarted = await stat(stamp).then((info) => info.mtimeMs).catch(() => 0);
  const lastReport = latest?.finishedAt ? Date.parse(latest.finishedAt) : 0;
  if (dueToStart(now, lastReport, lastStarted)) await startQuality(io, { cwd, config, now, dataDir, stamp, latestPath });
  if (io.env.CLAUDE_CODE_ENTRYPOINT?.startsWith('sdk')) return EXIT;
  await reportLines(io, { cwd, config, paths, latest, latestPath, lastReport, now });
  return undefined;
}

// Everything after the archive sweep: startup only.
async function startupLines(io, cwd, engineEnabled) {
  const config = configDirectory(io.env);
  if (config) await reportStaticPrefix(io, cwd, config);
  if (io.env.CLAUDE_CODE_ENABLE_FUNCTION_HOOKS !== '1') io.write('wt-rules-on-demand: inactive: Function Hooks require CLAUDE_CODE_ENABLE_FUNCTION_HOOKS=1.\n');
  if (!config) { io.write('wt-rules-on-demand: HOME or USERPROFILE unavailable; config directory unknown.\n'); return EXIT; }
  const paths = ruleDirectories(cwd, resolve(config));
  io.write(await revertNotificationLine(config, io.env.WT_ROD_QUALITY_DATA || qualityDataDir(config, io.env)));
  io.write(await dailyRollbackLines(config, io.env.WT_ROD_QUALITY_DATA || qualityDataDir(config, io.env)));
  const found = await ruleCopies(io, cwd, config, paths);
  if (!found.demand.length) return EXIT;
  const suppressed = await duplicateLines(io, found);
  if (!engineEnabled) { unservedLine(io, found.demand, suppressed); return EXIT; }
  return qualityLines(io, { cwd, config, paths });
}

// `event` is the parsed stdin payload; io = { env, write(text), cwd(), now(), spawn }.
export async function sessionStart(event, io) {
  // A disabled engine refuses nothing, so it announces no waiver either.
  const engineEnabled = ['true', '1'].includes(io.env.CLAUDE_PLUGIN_OPTION_ENABLED);
  announceTypes(io, engineEnabled);
  await sweepArchives(io);
  if (event.source && event.source !== 'startup') return EXIT;
  return startupLines(io, resolve(event.cwd || io.cwd()), engineEnabled);
}
