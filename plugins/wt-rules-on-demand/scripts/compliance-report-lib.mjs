// The per-rule compliance report behind compliance-report.mjs (see that file for what each column means). The host —
// arguments, environment, working directory, output lines and exit — arrives in `io`; the filesystem is node's own,
// rooted wherever the arguments point.
import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { parseRuntimeRule } from '../hooks/runtime-rule.js';
import { configDirectory, ruleDirectories } from '../paths.js';
import { assertSafeDataDir, qualityDataDir } from './rule-lifecycle-lib.mjs';
import { journalDeliveries, joinDeliveries } from './delivery-join.mjs';
import { readStoreArchives, readVerdictArchives, reportUnreadable, withArchivedServed, withArchivedSessions } from './store-archives.mjs';

const VALUE_OPTIONS = { '--store': 'storePath', '--store-archives': 'storeArchiveDir', '--project': 'project', '--config-dir': 'configOverride' };

// The options in order; the first unknown one stops the parse and is named in `unknown`.
export function parseReportArgs(args, cwd) {
  const options = { storePath: '', storeArchiveDir: '', json: false, project: cwd, configOverride: '', overrides: [] };
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--json') options.json = true;
    else if (Object.hasOwn(VALUE_OPTIONS, args[index])) options[VALUE_OPTIONS[args[index]]] = args[++index] ?? '';
    else if (args[index] === '--rules-dir') options.overrides.push(args[++index] ?? '');
    else return { ...options, unknown: args[index] };
  }
  return options;
}

// Same key the hook uses for its served counters (hooks.js keyOf).
const keyOf = (name) => name.replace(/[^a-z0-9._-]/gi, '_').toLowerCase();

async function defaultStorePath(configDir) {
  const root = join(configDir, 'plugins', 'store');
  const names = (await readdir(root)).filter((name) => /^wt-rules-on-demand[_-].*\.json$/.test(name));
  if (!names.length) throw new Error(`no wt-rules-on-demand store found under ${root}`);
  const candidates = await Promise.all(names.map(async (name) => ({ path: join(root, name), mtime: (await stat(join(root, name))).mtimeMs })));
  return candidates.sort((a, b) => b.mtime - a.mtime)[0].path;
}

async function declareRule(declared, directory, name) {
  try {
    const rule = parseRuntimeRule(name, await readFile(join(directory, name), 'utf8'));
    if (!declared.has(keyOf(name))) declared.set(keyOf(name), { name, checkable: Boolean(rule.compliance), invalid: rule.compliance?.kind === 'unregistered' ? `unknown compliance check ${rule.compliance.check}` : null });
  } catch (error) {
    if (!declared.has(keyOf(name))) declared.set(keyOf(name), { name, invalid: error.message });
  }
}

async function declaredChecks(rulesDirs) {
  const declared = new Map();
  for (const directory of rulesDirs) {
    let names;
    try {
      names = (await readdir(directory)).filter((name) => name.endsWith('.md'));
    } catch {
      continue;
    }
    for (const name of names) await declareRule(declared, directory, name);
  }
  return declared;
}

const storeArchiveTexts = (store) => Object.entries(store).filter(([name]) => name.startsWith('compliance-verdicts-archive-')).map(([, text]) => String(text));

// The live store's rows, served counters and sessions, with the archived ones summed back. A store that is not JSON is
// read as verdict rows itself; a failure part-way keeps whatever was already taken, as the report always did.
function storeContents(source, archiveLines, storeKeyArchives) {
  const contents = { lines: undefined, servedCounters: {}, sessions: {}, storeArchives: [] };
  try {
    const store = JSON.parse(source);
    contents.lines = [String(store['compliance-verdicts-jsonl'] ?? ''), ...archiveLines, ...storeArchiveTexts(store)].join('\n');
    contents.servedCounters = withArchivedServed(storeKeyArchives, store.served && typeof store.served === 'object' ? store.served : {});
    contents.sessions = withArchivedSessions(storeKeyArchives, store.sessions ?? {});
    contents.storeArchives = storeArchiveTexts(store);
  } catch {
    contents.lines = [source, ...archiveLines].join('\n');
  }
  return contents;
}

const applicabilityCounts = () => ({ applicable: 0, 'not applicable': 0, 'no act': 0, unknown: 0 });
// Old not-applicable rows cannot distinguish an exemption from an empty window.
function applicabilityOf(row) {
  if (Object.hasOwn(applicabilityCounts(), row.applicability)) return row.applicability;
  return ['followed', 'not followed'].includes(row.verdict) ? 'applicable' : 'unknown';
}
const rowFor = (report, name) => {
  report[name] ??= { served: 0, check: 'no check declared', injections: 0, followed: 0, 'not followed': 0, 'not applicable': 0, 'unregistered check': 0, unknown: 0, followRate: null, reasons: {}, unjudged: 0, duplicateRows: 0, discarded: 0, copies: 0, applicability: applicabilityCounts(), later: 0 };
  return report[name];
};
const parseLines = (text) => text.split('\n').filter(Boolean).map((line) => JSON.parse(line));

function joinedRows(contents, archiveLines) {
  const { lines, sessions, storeArchives } = contents;
  const archiveRows = parseLines([...archiveLines, ...storeArchives].join('\n'));
  return joinDeliveries(parseLines(lines), journalDeliveries(sessions), { archiveRows, archivesRead: archiveLines.length + storeArchives.length,
    contexts: Object.fromEntries(Object.entries(sessions).map(([id, session]) => [id, session.contexts ?? {}])), sessionOf: sessions });
}

function countRows(report, joined, nameOfKey) {
  for (const [field, entries] of [['unjudged', joined.unjudged], ['duplicateRows', joined.duplicateRows], ['discarded', joined.discarded], ['copies', joined.copies]]) {
    for (const entry of entries) rowFor(report, entry.rule)[field]++;
  }
  for (const row of joined.rows) {
    const counts = rowFor(report, row.rule);
    nameOfKey.set(keyOf(row.rule), row.rule);
    counts.injections += 1;
    counts.applicability[applicabilityOf(row)]++;
    if (row.later === true) counts.later++;
    if (Object.hasOwn(counts, row.verdict)) counts[row.verdict] += 1;
    if (row.reason) counts.reasons[row.reason] = (counts.reasons[row.reason] ?? 0) + 1;
  }
}

function countServed(report, servedCounters, nameOfKey, declared) {
  for (const [key, entry] of Object.entries(servedCounters)) {
    const name = nameOfKey.get(key) ?? declared.get(key)?.name ?? key;
    rowFor(report, name).served = Number(entry?.count) || 0;
  }
}

function labelCheck(name, counts, declared, checkable) {
  counts.check = checkable ? 'declared' : 'no check declared';
  if (declared.get(keyOf(name))?.invalid) counts.check = `invalid: ${declared.get(keyOf(name)).invalid}`;
}

function noteUnjudged(counts, checkable) {
  if (checkable && counts.served > 0 && counts.injections === 0) counts.note = 'served, but no verdict recorded';
  if (checkable && counts.unjudged) counts.note = [counts.note, `${counts.unjudged} deliveries without a verdict (open windows included)`].filter(Boolean).join(' | ');
}

function finishRow(name, counts, declared) {
  const applicable = counts.followed + counts['not followed'];
  counts.followRate = applicable ? counts.followed / applicable : null;
  const checkable = declared.get(keyOf(name))?.checkable ?? counts.injections > 0;
  labelCheck(name, counts, declared, checkable);
  noteUnjudged(counts, checkable);
}

function finishRows(report, declared) {
  for (const [name, counts] of Object.entries(report)) finishRow(name, counts, declared);
}

function printTable(report, log) {
  log('rule\tserved\tcheck\tverdicts\tfollowed\tnot followed\tnot applicable\tunregistered check\tunknown\tfollow rate\tnote\tunjudged\tduplicateRows\tdiscarded\tcopies\tapplicability A/NA/none/?\tlater');
  for (const [rule, counts] of Object.entries(report).sort(([a], [b]) => a.localeCompare(b))) {
    const rate = counts.followRate === null ? 'n/a' : `${(counts.followRate * 100).toFixed(1)}%`;
    const reasons = Object.entries(counts.reasons).map(([reason, count]) => `${count}× ${reason}`).join('; ');
    const note = [counts.note, reasons].filter(Boolean).join(' | ');
    log(`${rule}\t${counts.served}\t${counts.check}\t${counts.injections}\t${counts.followed}\t${counts['not followed']}\t${counts['not applicable']}\t${counts['unregistered check']}\t${counts.unknown}\t${rate}\t${note}\t${counts.unjudged}\t${counts.duplicateRows}\t${counts.discarded}\t${counts.copies}\t${Object.values(counts.applicability).join('/')}\t${counts.later}`);
  }
}

// The store is read BEFORE the archive directory is listed (store-archives.mjs): an eviction in between leaves a
// segment in both, counted once, never in neither.
async function readInputs(options, configDir) {
  const archiveDir = await assertSafeDataDir(qualityDataDir(configDir, {}));
  const namedStore = Boolean(options.storePath);
  const storePath = options.storePath || await defaultStorePath(configDir);
  const source = await readFile(storePath, 'utf8');
  const verdictArchives = await readVerdictArchives(archiveDir);
  // Served counters and contexts the hook moved out of an over-budget store, summed back with the live ones.
  const storeKeyRead = await readStoreArchives(namedStore ? options.storeArchiveDir : archiveDir);
  const unreadableArchives = reportUnreadable('compliance-report', [...verdictArchives.unreadable, ...storeKeyRead.unreadable]);
  return { source, archiveLines: verdictArchives.texts, storeKeyArchives: storeKeyRead.archives, unreadableArchives };
}

// io: { args, env, cwd, log(line), error(line), exit(code) }. An unknown option is named and exits 2 before anything
// is read; a missing config directory, store or unsafe data directory rejects.
export async function complianceReport(io) {
  const options = parseReportArgs(io.args, io.cwd);
  if (options.unknown !== undefined) {
    io.error(`unknown option: ${options.unknown}`);
    return io.exit(2);
  }
  const configDir = options.configOverride || configDirectory(io.env);
  if (!configDir) throw new Error('HOME or USERPROFILE required to locate config directory');
  const locations = ruleDirectories(options.project, configDir);
  const rulesDirs = options.overrides.length ? options.overrides : [locations.project, locations.user];
  const inputs = await readInputs(options, configDir);
  const contents = storeContents(inputs.source, inputs.archiveLines, inputs.storeKeyArchives);
  const declared = await declaredChecks(rulesDirs);
  const report = {};
  const nameOfKey = new Map();
  countRows(report, joinedRows(contents, inputs.archiveLines), nameOfKey);
  countServed(report, contents.servedCounters, nameOfKey, declared);
  finishRows(report, declared);
  if (options.json) io.log(JSON.stringify({ ...report, unreadableArchives: inputs.unreadableArchives }, null, 2));
  else printTable(report, io.log);
  return undefined;
}
