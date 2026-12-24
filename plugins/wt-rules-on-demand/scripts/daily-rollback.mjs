#!/usr/bin/env node
import { spawnSync as processSpawn } from 'node:child_process';
import { appendFile, mkdir, readFile, readdir, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicLatest, qualityCheck } from './quality-check.mjs';
import { measureStaticPrefix } from './prefix-size.mjs';
import { appendPrefixHistory, historyRecord } from './prefix-history.mjs';
import { assertSafeDataDir, qualityDataDir } from './rule-lifecycle-lib.mjs';
import { provisionalPass, provisionalProjectRoots, reportExcludedProjects, checkRollbackScope as checkScope, rollbackWindowArgs, mirrorDirArgs, persistRevertNotification } from './daily-provisional.mjs';
import { rollbackOutcomeLines } from './rollback-output.mjs';
import { serveWindowHours } from './serve-confirmation.mjs';
import { scriptHost } from './script-host.mjs';
import { hostSpawnSync } from './host-spawn.mjs';

const host = scriptHost(import.meta.url);

async function recordStaticPrefix(target, result) {
  await mkdir(target, { recursive: true });
  await atomicLatest(join(target, 'static-prefix-latest.json'), { ...result.staticPrefix, finishedAt: result.finishedAt });
  await appendPrefixHistory(join(target, 'static-prefix-history.jsonl'), historyRecord(result.staticPrefix, result.finishedAt));
}

// Spawn seam: dailyRollback below stays byte-identical, so its own spawn and scope-check names
// resolve to these dispatchers, which follow the runner of the call in flight (process spawn otherwise).
let activeRunner = processSpawn;
const spawnSync = (...args) => activeRunner(...args);
const checkRollbackScope = (result, scope, args) => checkScope(result, scope, args, { runner: activeRunner });

// Every call names its runner, so no earlier call's runner can leak into the next one.
async function dailyRollbackWithRunner(options) {
  activeRunner = options?.runner ?? processSpawn;
  return dailyRollback(options);
}
export { dailyRollbackWithRunner as dailyRollback };

async function dailyRollback(options) {
  const startedAt = new Date().toISOString();
  const config = options.configDirs[0];
  // Seen before anything is created: the data dirs below would otherwise make a mistyped profile look real.
  const missingConfigDirs = [];
  for (const dir of options.configDirs) await stat(dir).catch((error) => { if (['ENOENT', 'ENOTDIR'].includes(error.code)) missingConfigDirs.push(dir); });
  const dataDir = await assertSafeDataDir(options.dataDir ?? qualityDataDir(config));
  await mkdir(dataDir, { recursive: true });
  const dailyDir = join(dataDir, 'daily');
  await mkdir(dailyDir, { recursive: true });
  const journalPath = join(dataDir, 'rollback-journal.jsonl');
    const result = { ok: false, reverted: [], wouldRevert: [], provisional: [], confirmed: [], refused: [], failed: [], attention: [], withinNoise: [], skipped: [], notificationsFailed: [] };
  let code = 0;
  try {
    const active = await provisionalProjectRoots(options, result);
    code = await provisionalPass(options, active, result, journalPath);
    const verdictPath = join(dailyDir, `verdicts-${new Date().toISOString().replace(/:/g, '-')}-${process.pid}.jsonl`);
     const report = await (options.checkQuality ?? qualityCheck)({ ...options, followedRoots: active, dataDir, verdictPath });
    code = Math.max(code, await reportExcludedProjects(report.scopes, active, result));
    const coverage = report.coverage ?? {};
    const scan = report.scan ?? {};
     let bad = scan.scopeErrors?.[0] ?? coverage.gitErrors?.[0] ?? coverage.unknownMigrationDates?.[0] ?? coverage.missingScopeEvidence?.[0] ?? null;
    if (scan.filesFailed) bad = `${scan.filesFailed} transcript files failed`;
    if (!bad && scan.badLines + coverage.missingTimestamps > scan.linesRead * 0.01) bad = 'malformed lines or missing timestamps exceed 1%';
    if (!bad && !report.complete) bad = 'coverage incomplete';
    if (bad) throw new Error(`incomplete evidence: ${bad}`);
    await options.afterQualityCheck?.(report);
     if (options.apply) for (const scope of report.scopes) {
      if (scope.scope === 'project' && !active.includes(scope.projectRoot)) continue;
      const args = [fileURLToPath(new URL('./rollback-check.mjs', import.meta.url)),
        ...(scope.scope === 'user' ? ['--user', '--config-dir', resolve(scope.rulesDir, '..')] : ['--project', scope.projectRoot]),
        '--json', '--verdicts', report.verdictPath, '--mechanical-only', '--journal', journalPath, ...rollbackWindowArgs(options)];
       if (scope.scope === 'project') for (const dir of options.configDirs) args.push('--profile-dir', dir);
      if (scope.scope === 'user') for (const arg of mirrorDirArgs(options.mirrorDirs)) args.push(arg);
      code = Math.max(code, checkRollbackScope(result, scope, args));
    }
    result.ok = code === 0;
    if (result.ok) {
      const files = (await readdir(dailyDir)).filter((name) => /^verdicts-.*\.jsonl$/.test(name)).sort();
      for (const name of files.slice(0, -14)) await rm(join(dailyDir, name));
    }
  } catch (error) { result.error = error.message; code = Math.max(code, 1); }
  // Measured after the reverts, so a rule moved back to static tonight is in tonight's figure.
  if (options.measurePrefix || options.prefix) {
    try { result.staticPrefix = await (options.measurePrefix ?? measureStaticPrefix)({ configDirs: options.configDirs, roots: [options.project], days: options.days ?? 7, missingConfigDirs, ...options.prefix }); }
    catch (error) { result.staticPrefix = { status: 'error', error: error.message, checks: [] }; }
  }
  // Read back the journal: a child can revert and crash before returning its outcomes.
  try {
    const journal = await readFile(journalPath, 'utf8').catch((error) => error.code === 'ENOENT' ? '' : Promise.reject(error));
    const notify = options.notifyCommand ?? (process.env.WT_ROD_NOTIFY_COMMAND ? JSON.parse(process.env.WT_ROD_NOTIFY_COMMAND) : null);
    if (notify && (!Array.isArray(notify) || !notify.length || notify.some((arg) => typeof arg !== 'string' || !arg))) throw new Error('notify command must be a nonempty JSON argv array');
    const pending = new Map(), delivered = new Set(), fallback = new Set();
    const keyOf = (row) => JSON.stringify([row.scope, row.root ?? row.configDir ?? null, row.rule, row.at]);
    for (const line of journal.split('\n').filter(Boolean)) {
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if ((row.action !== 'reverted' && !row.restorationFailed) || !row.at) continue;
      const key = keyOf(row);
      if (row.state === 'delivered') delivered.add(key);
      else if (row.state === 'fallback') { fallback.add(key); pending.set(key, row); }
      else if (row.state || row.at >= startedAt) pending.set(key, row);
    }
    for (const [key, row] of pending) {
      if (delivered.has(key)) continue;
      if (row.state === 'pending') {
        const ledger = join(row.scope === 'user' ? row.configDir ?? config : row.root, row.scope === 'user' ? 'rules-on-demand-ledger.jsonl' : '.claude/rules-on-demand-ledger.jsonl');
        const text = await readFile(ledger, 'utf8').catch((error) => error.code === 'ENOENT' ? '' : Promise.reject(error));
        const reverted = text.split('\n').some((line) => { try { const entry = JSON.parse(line); return entry.action === 'revert' && entry.rule === row.rule && Date.parse(entry.time) >= Date.parse(row.at); } catch { return false; } });
        if (!reverted) continue;
      }
      const payload = { event: row.restorationFailed ? 'rule restoration failed' : 'rule reverted', scope: row.scope, root: row.root ?? null, ...(row.configDir ? { configDir: row.configDir } : {}), rule: row.rule, reason: row.reason, pValue: row.pValue ?? null, at: row.at };
      if (notify) {
        const sent = spawnSync(notify[0], notify.slice(1), { input: JSON.stringify(payload) + '\n', encoding: 'utf8', shell: false });
        if (sent.error || sent.status !== 0) {
          result.notificationsFailed.push({ rule: row.rule, error: sent.error?.message ?? sent.stderr });
          if (!fallback.has(key)) {
            await persistRevertNotification(dataDir, payload);
            await appendFile(journalPath, JSON.stringify({ ...row, state: 'fallback' }) + '\n');
          }
          continue;
        }
      } else if (!fallback.has(key)) await persistRevertNotification(dataDir, payload);
      await appendFile(journalPath, JSON.stringify({ ...row, state: 'delivered' }) + '\n');
    }
  } catch (error) { result.notificationsFailed.push({ error: error.message }); }
   result.finishedAt = new Date().toISOString();
   if (result.staticPrefix) {
     // The env-less data dir is the one every session's hook reads, whatever CLAUDE_PLUGIN_DATA says in either process.
     for (const dir of options.configDirs) {
       if (missingConfigDirs.includes(dir)) continue;
       try {
         const target = await assertSafeDataDir(qualityDataDir(dir, {}));
         await recordStaticPrefix(target, result);
       } catch (error) { result.staticPrefix.recordError = `${dir}: ${error.message}`; }
     }
     if (result.staticPrefix.status === 'over' && process.env.WT_ROD_DAILY !== '1') {
       try {
         const notify = options.notifyCommand ?? (process.env.WT_ROD_NOTIFY_COMMAND ? JSON.parse(process.env.WT_ROD_NOTIFY_COMMAND) : null);
         if (notify) {
           if (!Array.isArray(notify) || !notify.length || notify.some((arg) => typeof arg !== 'string' || !arg)) throw new Error('notify command must be a nonempty JSON argv array');
           const { limit, checks } = result.staticPrefix;
           const payload = { event: 'static prefix over limit', day: result.finishedAt.slice(0, 10), limit,
             checks: checks.filter((check) => check.status === 'over').map(({ configDir, root, totalChars, loadedChars, fileCount, totalLimit, largest }) => ({ configDir, root, totalChars, loadedChars, fileCount, totalLimit, largest })) };
           const sent = spawnSync(notify[0], notify.slice(1), { input: JSON.stringify(payload) + '\n', encoding: 'utf8', shell: false });
           if (sent.error || sent.status !== 0) throw sent.error ?? new Error(sent.stderr || `notify exit ${sent.status}`);
         }
       } catch (error) { result.prefixNotifyFailed = [{ error: error.message }]; }
     }
     if (code === 0) {
       if (result.staticPrefix.status === 'over') code = 4;
       else if (['unknown', 'error'].includes(result.staticPrefix.status) || result.staticPrefix.recordError) code = 1;
     }
   }
   await atomicLatest(join(dataDir, 'daily-rollback-latest.json'), result);
  return { result, code };
}

// Exit: 0 clean (including prefix warn), 1 incomplete/unknown/error, 3 refused rollback, 4 static prefix over limit.
if (host.argv()[1] && resolve(host.argv()[1]) === fileURLToPath(import.meta.url)) {
    const options = { configDirs: [], projectsDirs: [], mirrorDirs: [], projects: [], project: host.cwd(), days: 7, prefix: {}, apply: host.env().WT_ROD_REAL_REVERT === '1' };
  try {
    for (let i = 2; i < host.argv().length; i++) {
      const flag = host.argv()[i];
      if (flag === '--config-dir') options.configDirs.push(resolve(host.argv()[++i]));
      else if (flag === '--projects-dir') options.projectsDirs.push(resolve(host.argv()[++i]));
      else if (flag === '--mirror-dir') options.mirrorDirs.push(resolve(host.argv()[++i]));
      else if (flag === '--data-dir') options.dataDir = resolve(host.argv()[++i]);
      else if (flag === '--project') { options.project = resolve(host.argv()[++i]); options.projects.push(options.project); }
       else if (flag === '--since') options.since = host.argv()[++i];
       else if (flag === '--serve-window-hours') options.serveWindowHours = serveWindowHours(host.argv()[++i] ?? NaN);
       else if (flag === '--days') options.days = Number(host.argv()[++i]);
       else if (flag === '--prefix-limit') options.prefix.totalLimit = Number(host.argv()[++i]);
       else if (flag === '--prefix-context-tokens') options.prefix.contextTokens = Number(host.argv()[++i]);
      else if (flag === '--apply') options.apply = true;
      else if (flag === '--json') options.json = true;
      else throw new Error(`unknown option: ${flag}`);
    }
    if (!options.configDirs.length) options.configDirs = [resolve(host.env().CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'))];
    if (!options.projectsDirs.length) options.projectsDirs = options.configDirs.map((dir) => join(dir, 'projects'));
    // The host only fills in what the command line does not set: parsed options are spread last.
    const prefix = { ...host.prefixOptions?.(), configDirs: options.configDirs, roots: [options.project], days: options.days, ...options.prefix };
    const { result, code } = await dailyRollbackWithRunner({ ...options, prefix, runner: hostSpawnSync(host) });
    if (options.json) host.log(JSON.stringify(result));
    else {
      for (const line of rollbackOutcomeLines(result)) host.log(line);
      if (result.error) host.error(`daily-rollback: ${result.error}`);
    }
    host.setExitCode(code);
  } catch (error) { host.error(`daily-rollback: ${error.message}`); host.setExitCode(1); }
}
