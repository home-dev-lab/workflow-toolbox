import { createReadStream } from 'node:fs';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { basename, dirname, join, resolve } from 'node:path';
import { migrateRule, migrationPreflight, readSpec, revertRule, retireRule, triggersHash } from './rule-lifecycle-lib.mjs';
import { configDirectory, ruleDirectories } from '../paths.js';
import { createHash } from 'node:crypto';
import { timeRegex } from './regex-timing.mjs';
import { argumentEvidence, bounded } from '../hooks/evidence.js';
import { triggerMatches } from '../hooks/trigger-match.js';
import { discoverFiles } from './discover-files.mjs';
import { assertProfiles } from './profile-check.mjs';
import { parseRuntimeRule } from '../hooks/runtime-rule.js';

// The rules CLI body. `rules.mjs` runs it unconditionally with the real process host; a test passes its own host
// (env, cwd, output lines, exit status, managed-policy options) and runs it in process.
export function processHost() {
  return {
    env: process.env,
    cwd: () => process.cwd(),
    log: (...args) => console.log(...args),
    error: (...args) => console.error(...args),
    write: (text) => process.stdout.write(text),
    fail: (code) => { process.exitCode = code; },
    exit: (code) => process.exit(code),
    policy: {},
  };
}

const booleanOptions = new Set(['all', 'user', 'json']);
function parseOptions(rawOptions) {
  const options = {};
  for (let index = 0; index < rawOptions.length; index += 1) {
    const key = rawOptions[index];
    if (!key.startsWith('--')) throw new Error(`unexpected argument: ${key}`);
    const name = key.slice(2);
    const value = booleanOptions.has(name) ? true : rawOptions[++index] ?? true;
    if (['assume-loaded', 'mirror-dir', 'dir'].includes(name)) options[name] = [...(options[name] ?? []), value];
    else options[name] = value;
  }
  return options;
}

function resolveContext(command, subject, options, host) {
  const project = resolve(String(options.project || host.cwd()));
  const scope = options.user ? 'user' : 'project';
  const configDir = resolve(String(options['config-dir'] || configDirectory(host.env) || (() => { throw new Error('HOME or USERPROFILE required'); })()));
  const lifecycleRoot = scope === 'user' ? configDir : project;
  const mirrorDirs = (options['mirror-dir'] ?? []).map((path) => resolve(String(path)));
  const assumedLoaded = (options['assume-loaded'] ?? []).map((path) => resolve(String(path)));
  return { command, subject, options, project, scope, configDir, lifecycleRoot, mirrorDirs, assumedLoaded, host };
}

export function parseRulesArgs(argv, host) {
  const [command, subject, ...remaining] = argv;
  const rawOptions = command === 'check-rules' ? [subject, ...remaining].filter((item) => item !== undefined) : remaining;
  return resolveContext(command, subject, parseOptions(rawOptions), host);
}

function usage(host) {
  host.error('       rules.mjs check-rules --dir <rules-on-demand dir> [--dir <dir> ...] [--corpus <file> --time-bound-ms <n>] [--json]');
  host.error('usage: rules.mjs prove-triggers <rule.md> --transcripts <dir> --spec <file> [--project <dir> | --user [--config-dir <dir>]] [--output <file>]');
  host.error('       rules.mjs migrate <rule.md | wt/rule.md> (--project <dir> | --user [--config-dir <dir>] [--mirror-dir <dir> ...] [--assume-loaded <dir> ...]) --spec <file> (--proof <file> | --no-proof <reason>)');
  host.error('       rules.mjs revert (<rule.md> | --all) (--project <dir> | --user [--config-dir <dir>] [--mirror-dir <dir> ...])');
  host.error('       Repeat --mirror-dir and --assume-loaded for multiple profiles; commas are literal path characters.');
  host.error('       rules.mjs retire <rule.md | wt/rule.md> --reason "<text>" (--project <dir> | --user [--config-dir <dir>])');
  host.exit(2);
}

function isTimingRegex(regex) {
  return regex && typeof regex.test === 'function' && typeof regex.source === 'string';
}
function triggerTimingPatterns(rule) {
  const patterns = [];
  for (const [index, trigger] of rule.triggers.entries()) for (const [key, regex] of Object.entries(trigger))
    if (isTimingRegex(regex)) patterns.push([`trigger-${index}-${key}`, regex]);
  return patterns;
}
function appendComplianceTimingPatterns(patterns, compliance) {
  for (const [key, regex] of Object.entries(compliance)) {
    if (isTimingRegex(regex)) patterns.push([`compliance-${key}`, regex]);
    if (Array.isArray(regex)) for (const [index, part] of regex.entries())
      if (isTimingRegex(part)) patterns.push([`compliance-${key}-${index}`, part]);
  }
}
async function timedPatterns(rule, corpus, boundMs) {
  const patterns = triggerTimingPatterns(rule);
  const compliance = rule.compliance;
  if (compliance) appendComplianceTimingPatterns(patterns, compliance);
  const slow = [];
  for (const [patternId, regex] of patterns) {
    if (!corpus.length) break;
    let operation = 'test';
    if (patternId === 'compliance-id') operation = 'exec';
    else if (patternId === 'compliance-value' || patternId === 'compliance-matchBlock') operation = 'matchAll';
    const result = await timeRegex({ source: regex.source, flags: regex.flags, corpus, boundMs, operation });
    if (result.error) slow.push({ status: 'error', patternId, reason: result.error });
    else if (result.ms !== null && result.ms >= boundMs) slow.push({ status: 'slow', patternId, ms: result.ms });
  }
  return slow;
}

const invalidCorpusItem = (item) => typeof item !== 'string' && (typeof item !== 'object' || item === null || typeof item.command !== 'string');
async function readCorpus(options) {
  const parsedCorpus = options.corpus ? JSON.parse(await readFile(resolve(String(options.corpus)), 'utf8')) : [];
  let rawCorpus = parsedCorpus;
  if (!Array.isArray(rawCorpus)) {
    rawCorpus = null;
    if (parsedCorpus && Array.isArray(parsedCorpus.positives) && Array.isArray(parsedCorpus.negatives))
      rawCorpus = [...parsedCorpus.positives, ...parsedCorpus.negatives];
  }
  if (!Array.isArray(rawCorpus) || rawCorpus.some(invalidCorpusItem))
    throw new Error('corpus must be an array of strings or objects with a command field');
  return rawCorpus.map((item) => bounded(typeof item === 'string' ? item : item.command));
}

async function checkedRows(dirs, corpus, boundMs) {
  const rows = [];
  for (const dir of dirs) {
    for (const name of (await readdir(resolve(String(dir)))).filter((item) => item.endsWith('.md'))) {
      const file = join(resolve(String(dir)), name);
      try {
        const rule = parseRuntimeRule(name, await readFile(file, 'utf8'));
        rows.push({ file, status: rule.compliance?.kind === 'unregistered' ? 'degraded' : 'ok', ...(rule.compliance?.reason && rule.compliance.kind === 'unregistered' ? { reason: rule.compliance.reason } : {}) });
         rows.push(...(await timedPatterns(rule, corpus, boundMs)).map((slow) => ({ file, ...slow })));
      } catch (error) { rows.push({ file, status: 'skipped', reason: error.message }); }
    }
  }
  return rows;
}

function printCheckedRows(rows, options, host) {
  if (options.json) host.log(JSON.stringify(rows, null, 2));
  else for (const row of rows) {
    const reason = row.reason ? `\t${row.reason}` : '';
    if (row.status === 'slow') host.log(`slow ${basename(row.file)} ${row.patternId} ${row.ms.toFixed(3)}`);
    else host.log(`${row.status}\t${row.file}${reason}`);
  }
}

async function checkRules({ options, host }) {
  if (!options.dir?.length) usage(host);
  const boundMs = options['time-bound-ms'] === undefined ? 50 : Number(options['time-bound-ms']);
  if (!Number.isFinite(boundMs) || boundMs <= 0) throw new Error('time-bound-ms must be a positive finite number');
  const corpus = await readCorpus(options);
  const rows = await checkedRows(options.dir, corpus, boundMs);
  printCheckedRows(rows, options, host);
   if (rows.some((row) => ['skipped', 'slow', 'error'].includes(row.status))) host.fail(1);
}

const textOfPrompt = (row) => {
  if (row?.type !== 'user') return '';
  const content = row.message?.content;
  if (Array.isArray(content)) return content.filter((block) => block?.type === 'text').map((block) => block.text ?? '').join(' ');
  return typeof content === 'string' ? content : '';
};

function toolCandidate(block) {
  const input = block.input && typeof block.input === 'object' ? block.input : {};
  // `input` = the JSON of the call's arguments, the subject the engine tests an `input-regex` against.
  return { channel: 'tool', tool: block.name ?? '', text: bounded(input.command), command: bounded(input.command), path: bounded(input.path ?? input.file_path), input: argumentEvidence(input) };
}

function candidates(row) {
  const found = [];
  const prompt = textOfPrompt(row);
  if (prompt) found.push({ channel: 'prompt', text: prompt });
  for (const block of Array.isArray(row?.message?.content) ? row.message.content : []) {
    if (block?.type !== 'tool_use') continue;
    found.push(toolCandidate(block));
  }
  return found;
}

function matchCandidate(item, file, lineNumber, scan) {
  const { spec, compiled, byTrigger, examples } = scan;
   for (let index = 0; index < spec.triggers.length; index += 1) {
     if (spec.triggers[index].detector) continue;
     if (!triggerMatches(compiled[index], item)) continue;
    byTrigger[index].matches += 1;
    if (examples.length < 5) examples.push({ file: basename(file), line: lineNumber, channel: item.channel, tool: item.tool || null, sample: (item.text || item.path || item.input || '').slice(0, 160) });
  }
}

async function scanTranscriptFile(file, scan) {
  const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
  let lineNumber = 0;
  for await (const line of lines) {
    lineNumber += 1;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    for (const item of candidates(row)) {
      scan.inspected += 1;
      matchCandidate(item, file, lineNumber, scan);
    }
  }
}

function proveReport(cli, body, scan, skippedLinks) {
  const { subject, scope, lifecycleRoot } = cli;
  const { spec, byTrigger, examples, inspected } = scan;
  return {
     rule: basename(subject), scope, scopeRoot: lifecycleRoot, bodyHash: createHash('sha256').update(body).digest('hex'), triggersHash: triggersHash(spec.triggers), inspected,
    matches: byTrigger.reduce((sum, row) => sum + row.matches, 0), byTrigger, examples,
    skipped: skippedLinks.length, skippedFiles: skippedLinks.map((path) => basename(path)),
    generatedAt: new Date().toISOString(),
  };
}

async function writeProveReport(cli, report) {
  const { options, host } = cli;
  const rendered = `${JSON.stringify(report, null, 2)}\n`;
  if (options.output) { await mkdir(dirname(resolve(String(options.output))), { recursive: true }); await writeFile(resolve(String(options.output)), rendered); }
  host.write(rendered);
}

async function prove(cli) {
  const { subject, options, lifecycleRoot, scope, host } = cli;
  if (!subject || !options.spec || !options.transcripts) usage(host);
  const transcripts = resolve(String(options.transcripts));
  if (!(await stat(transcripts).then((info) => info.isDirectory(), () => false))) throw new Error(`transcripts directory does not exist: ${transcripts}`);
  const spec = await readSpec(resolve(String(options.spec)));
  const { body, rendered: migrationText } = await migrationPreflight(lifecycleRoot, subject, spec, scope);
  const compiled = parseRuntimeRule(basename(subject), migrationText).triggers;
   const byTrigger = spec.triggers.map((trigger) => ({ trigger, matches: 0,
     ...(trigger.detector ? { outcome: 'not provable from transcripts (environment-dependent detector)' } : {}) }));
  const scan = { spec, compiled, byTrigger, examples: [], inspected: 0 };
  const skippedLinks = [];
   for (const [, file] of await discoverFiles(transcripts, { recursive: true, suffix: '.jsonl', dangling: skippedLinks })) await scanTranscriptFile(file, scan);
  const report = proveReport(cli, body, scan, skippedLinks);
  await writeProveReport(cli, report);
  // A dangling symlink is never silent: it is counted above AND named on stderr, visible even
  // to a caller that only reads the exit code and stdout summary line, not the full JSON.
  for (const path of skippedLinks) { host.error(`rules: skipped dangling symlink ${path}`); }
    if (!report.matches && !byTrigger.some((row) => row.outcome)) { host.fail(1); }
}

async function proofEvidence(options, subject, spec, hash, bodyHash, lifecycleRoot) {
  const proof = JSON.parse(await readFile(resolve(String(options.proof)), 'utf8'));
  if (proof.rule !== basename(subject) || proof.triggersHash !== hash || proof.bodyHash !== bodyHash || proof.scopeRoot !== lifecycleRoot) { throw new Error('proof does not match this rule body, scope root and trigger spec'); }
    const zero = spec.triggers.map((trigger, i) => {
      const proved = proof.byTrigger?.[i]?.matches || trigger.detector && proof.byTrigger?.[i]?.outcome === 'not provable from transcripts (environment-dependent detector)';
      return proved ? null : `${i} (${trigger.kind}: ${trigger.tool ?? trigger.regex})`;
    }).filter((item) => item !== null);
  if (zero.length) throw new Error(`proof has zero matches for triggers: ${zero.join(', ')}`);
  return { proof: { matches: proof.matches, transcriptsInspected: proof.inspected, generatedAt: proof.generatedAt } };
}

async function migrationProof(cli, spec, hash, bodyHash) {
  const { options, subject, lifecycleRoot } = cli;
  if (options.proof) return proofEvidence(options, subject, spec, hash, bodyHash, lifecycleRoot);
  if (typeof options['no-proof'] === 'string' && options['no-proof'].trim()) return { noProofReason: options['no-proof'].trim(), unproven: true };
  throw new Error('proof is required; pass --proof <report.json> or --no-proof "<reason>"');
}

async function migrate(cli) {
  const { subject, options, scope, lifecycleRoot, configDir, mirrorDirs, assumedLoaded, host } = cli;
  if (!subject || (!options.project && !options.user) || !options.spec) usage(host);
  const spec = await readSpec(resolve(String(options.spec)));
  const hash = triggersHash(spec.triggers);
  const bodyHash = createHash('sha256').update(await readFile(resolve(lifecycleRoot, scope === 'user' ? 'rules' : join('.claude', 'rules'), subject))).digest('hex');
  if (scope === 'user') {
    await assertProfiles(configDir, mirrorDirs, assumedLoaded, host.env, host.policy);
    for (const dir of [configDir, ...mirrorDirs])
      host.error(`rules: profile ${dir}: not refused by static checks; migration is provisional until the engine is observed serving the rule.`);
  }
  const proof = await migrationProof(cli, spec, hash, bodyHash);
  const result = await migrateRule(lifecycleRoot, subject, spec, { ...proof, assumedLoaded }, { scope, mirrorDirs, configDir });
  host.log(`migrated ${result.name} to ${result.destination}`);
}

// A revert needs a scope (project or user) and a subject (a rule name or --all).
const revertTargeted = (subject, options, all) => (options.project || options.user) && (subject || all);

const demandRuleNames = async (demandDir) =>
  (await readdir(demandDir).catch((error) => error.code === 'ENOENT' ? [] : Promise.reject(error))).filter((name) => name.endsWith('.md'));

async function revert({ subject, options, scope, lifecycleRoot, mirrorDirs, host }) {
   const all = subject === '--all' || options.all;
  if (!revertTargeted(subject, options, all)) usage(host);
  const demandDir = ruleDirectories(lifecycleRoot, lifecycleRoot)[scope === 'user' ? 'user' : 'project'];
  const names = all ? await demandRuleNames(demandDir) : [subject];
  let changed = 0;
  for (const name of names) if ((await revertRule(lifecycleRoot, name, 'manual', { scope, mirrorDirs })).changed) changed += 1;
  host.log(`reverted ${changed} rule${changed === 1 ? '' : 's'}`);
}

async function retire({ subject, options, scope, lifecycleRoot, mirrorDirs, host }) {
  if (!subject || !options.reason || (!options.project && !options.user)) usage(host);
  host.log(`retired to ${await retireRule(lifecycleRoot, subject, String(options.reason), { scope, mirrorDirs })}`);
}

const commands = new Map([['check-rules', checkRules], ['prove-triggers', prove], ['migrate', migrate], ['revert', revert], ['retire', retire]]);

export async function runRules(argv, host) {
  const cli = parseRulesArgs(argv, host);
  try {
    const command = commands.get(cli.command);
    if (command) await command(cli);
    else usage(host);
  } catch (error) {
    host.error(`rules: ${error.message}`);
    host.fail(1);
  }
}
