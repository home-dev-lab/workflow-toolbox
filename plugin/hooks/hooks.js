import { LOOP_BOUNDS, PHASES } from './lifecycle-phases.js';
import { actorWorktreeName } from '../bin/lib/host/pane-paths.mjs';
import { SNAPSHOT_PROGRAM } from './snapshot-program.js';
import { stripAnsiAndControl } from './text-sanitize.js';
import { COLORS, cellWidth, drawControl, fitControlLabel, elementKey, evidenceLines, paneColumns, snapshotClock, stageColumns, stateWords, textStyle } from './pane-design.js';

const PANE_ID = 'wt-what-is-running';
let paneSequence = 0;
function nextPaneId() {
  paneSequence += 1;
  return `${PANE_ID}-${Date.now().toString(36)}-${paneSequence.toString(36)}`;
}
export const COLLECTOR_TIMEOUT_MS = 30_000;
export const PLUGIN_VERSION = '0.184.0';
export const SLOW_RENDER_THRESHOLD_MS = 50;
export const MISSED_RENDERS_BEFORE_STOP = 3;
export const RENDER_JOURNAL_MAX_BYTES = 64 * 1024;
// The hooks module runs without Node globals, so the platform is read from the URL itself:
// a file URL on Windows carries a drive letter (/C:/...) or a UNC host, never on POSIX.
export function fileUrlPath(url, platform) {
  const pathname = decodeURIComponent(url.pathname);
  const windows = platform ? platform === 'win32' : (/^\/[A-Za-z]:/.test(pathname) || Boolean(url.hostname));
  if (!windows) return pathname;
  const windowsPath = pathname.replaceAll('/', '\\');
  return url.hostname ? `\\\\${url.hostname}${windowsPath}` : windowsPath.replace(/^\\(?=[A-Za-z]:)/, '');
}
const RENDER_JOURNAL_PROGRAM = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const [file, line, maxText] = process.argv.slice(1);
const max = Number(maxText);
fs.mkdirSync(path.dirname(file), { recursive: true });
let lines = [];
try { lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean); } catch {}
lines.push(line);
while (lines.length > 1 && Buffer.byteLength(lines.join('\n') + '\n') > max) lines.shift();
let output = lines.join('\n') + '\n';
if (Buffer.byteLength(output) > max) output = line.slice(0, Math.max(0, max - 1)) + '\n';
fs.writeFileSync(file, output);
`;
export const WORKFLOW_TOOLBOX_LAYOUT = Object.freeze({
  laneDirName: '.lane',
  worktreesDirName: 'worktrees',
  scripts: {
    laneWorker: ['wt-lane.mjs', 'wt-lane'],
    pilotRunner: ['wt-pilot-runner.mjs', 'wt-pilot-runner'],
    companion: 'codex-companion.mjs',
    artifactServer: 'wt-artifact-server.mjs',
    suiteLock: ['wt-suite-lock.mjs', 'wt-suite-lock'],
  },
  executables: { opencode: 'opencode', codex: 'codex', bun: 'bun', pythonPattern: '^python(?:\\d+(?:\\.\\d+)*)?$' },
  services: { brokerPackage: 'atrium', brokerPathPattern: '(?:^|/)atrium(?:/|$)', brokerLabel: 'Atrium broker' },
  baseBranches: ['main', 'develop'],
});
function unavailableSnapshot(reason) {
  return {
    collectors: {
      work: { value: { rows: [], sessions: [] }, availability: { status: 'unknown', reason } },
      processes: { value: { services: { count: 0, items: [] }, helpers: { count: 0, oldest: 'unknown', items: [] } }, availability: { status: 'unknown', reason } },
    },
    discovery: 'unknown', rows: [], sessions: [], services: { count: 0, items: [] }, helpers: { count: 0, oldest: 'unknown', items: [] }, collectedAt: 'unknown',
  };
}
const UNKNOWN_SNAPSHOT = unavailableSnapshot('reading…');

function pathBase(value) {
  return String(value || '').replace(/[\\/]+$/, '').split(/[\\/]/).at(-1) || null;
}

function pathJoin(root, name) {
  const value = String(root || '').replace(/[\\/]+$/, '');
  return value + (value.includes('\\') && !value.includes('/') ? '\\' : '/') + name;
}

// A session whose working directory sits in its project's `.claude` tree (the directory itself, a worktree or a
// plugin under it) belongs to the project that owns that `.claude`, never to a project named `.claude`.
export function projectRootOf(cwd) {
  const value = String(cwd || '').replace(/[\\/]+$/, '');
  const match = /^(.*?)[\\/]\.claude(?:[\\/].*)?$/.exec(value);
  return match && match[1] ? match[1] : value;
}

// The user's wording for a test leftover; without one the collector uses its own default.
function leftoverWording(options) {
  const wording = options?.testLeftoverLabel;
  return typeof wording === 'string' && wording.trim() ? wording.trim() : undefined;
}

async function pathsOf($, options, sessionCwd) {
  sessionCwd = projectRootOf(sessionCwd);
  const configured = (name) => typeof options?.[name] === 'string' && options[name].trim() ? options[name].trim() : null;
  let configDir = configured('configDir');
  let home;
  if (!configDir) {
    try { configDir = await $.env.get('CLAUDE_CONFIG_DIR'); } catch {}
    if (!configDir) try { home = await $.env.get('HOME'); } catch {}
    if (!home) try { home = await $.env.get('USERPROFILE'); } catch {}
    configDir = configDir || pathJoin(home || sessionCwd, '.claude');
  }
  let stateHome;
  try { stateHome = await $.env.get('XDG_STATE_HOME'); } catch {}
  let suiteLockRoot;
  try { suiteLockRoot = await $.env.get('WT_SUITE_LOCK_DIR'); } catch {}
  if (!home) try { home = await $.env.get('HOME'); } catch {}
  if (!home) try { home = await $.env.get('USERPROFILE'); } catch {}
  const stateRoot = stateHome || pathJoin(home || sessionCwd, '.local/state');
  return {
    configDir,
    stateRoot,
    livenessDir: configured('livenessDir') || pathJoin(stateRoot, 'wt-liveness'),
    suiteLockRoot: suiteLockRoot || pathJoin(stateRoot, 'wt-suite-lock'),
    suiteRoot: configured('suiteRoot') || pathJoin(sessionCwd, '.claude'),
    extraRoots: (Array.isArray(options?.extraRoots) ? options.extraRoots : String(options?.extraRoots ?? '').split(/[,\n]/)).map((root) => (typeof root === 'string' ? root.trim() : '')).filter(Boolean),
    linkBase: typeof options?.linkBase === 'string' ? options.linkBase : '',
    plankaBaseUrl: typeof options?.plankaBaseUrl === 'string' ? options.plankaBaseUrl : '',
    plankaConfigFile: configured('plankaConfigFile') || '',
    procRoot: typeof options?.procRoot === 'string' ? options.procRoot : undefined,
    // The pane's own resolver asks for the default process root; a direct collector call that names
    // neither keeps process discovery off, as before the procfs move.
    processScan: true,
    now: typeof options?.now === 'string' ? options.now : undefined,
    activeWindowMin: Number(options?.activeWindowMin) > 0 ? Number(options.activeWindowMin) : 10,
  };
}

export async function readSnapshot($, paths, layout = WORKFLOW_TOOLBOX_LAYOUT, timeoutMs = COLLECTOR_TIMEOUT_MS) {
  try {
    // Test-only real-host seam: the control-character probe needs the host to render a fixed reproducing snapshot.
    let snapshotFile;
    try { snapshotFile = await $.env?.get?.('WT_WHAT_IS_RUNNING_SNAPSHOT_FILE'); } catch {}
    const collectorBootstrap = SNAPSHOT_PROGRAM.length > 0
      ? "Promise.all([import(process.argv[1]), import(new URL('../bin/lib/host/lane-host-dir.mjs', process.argv[1])), import(new URL('../bin/lib/host/procfs.mjs', process.argv[1]))]).then(([{ SNAPSHOT_PROGRAM }, { laneHostDir, ensureLaneHostDir }, { createProcfs }]) => Function('require', 'laneHostDir', 'ensureLaneHostDir', 'createProcfs', SNAPSHOT_PROGRAM)(require, laneHostDir, ensureLaneHostDir, createProcfs))"
      : '';
    const result = await $.process.run(
      snapshotFile
        ? ['node', '-e', "process.stdout.write(require('node:fs').readFileSync(process.argv[1], 'utf8'))", snapshotFile]
        : ['node', '-e', collectorBootstrap, new URL('./snapshot-program.js', import.meta.url).href, JSON.stringify({ ...paths, priceTableFile: fileUrlPath(new URL('../pricing/model-prices.json', import.meta.url)), layout: paths.layout || layout })],
      { timeoutMs },
    );
    if (result?.exitCode !== 0) {
      const stderr = typeof result?.stderr === 'string' ? result.stderr.split(/\r?\n/).find((line) => line.trim())?.trim() : null;
      return unavailableSnapshot(`collector failed (exit code ${result?.exitCode ?? 'unknown'}; ${(stderr || 'no stderr').slice(0, 160)})`);
    }
    if (typeof result.stdout !== 'string') return unavailableSnapshot('collector failed (stdout unavailable)');
    let parsed;
    try { parsed = JSON.parse(result.stdout); } catch { return unavailableSnapshot('collector failed (invalid JSON output)'); }
    return Array.isArray(parsed?.rows) && ['available', 'partial', 'unknown'].includes(parsed.discovery)
      ? parsed
      : unavailableSnapshot('collector failed (invalid snapshot output)');
  } catch (error) {
    const detail = [error?.name, error?.code, error?.message].filter(Boolean).join(' ');
    return /timeout|timed?\s*out|ETIMEDOUT/i.test(detail)
      ? unavailableSnapshot(`collector timed out after ${timeoutMs / 1000} s: ${String(error?.message || error || 'timeout').split(/\r?\n/)[0].slice(0, 240)}`)
      : unavailableSnapshot(`collector failed (${String(error?.message || error || 'unknown error').split(/\r?\n/)[0].slice(0, 160)})`);
  }
}

function node(Component, props = {}, ...children) {
  const kept = children.flat().filter((child) => child !== null && child !== undefined);
  return Component(kept.length ? { ...props, children: kept } : props);
}

function sanitizeRenderedText(value, repairs, path = '$') {
  if (typeof value === 'string') {
    const stripped = stripAnsiAndControl(value);
    if (repairs && stripped !== value) repairs.push({ path, before: value, after: stripped });
    return stripped.replace(/\[/g, '(').replace(/\]/g, ')');
  }
  if (Array.isArray(value)) return value.map((item, index) => sanitizeRenderedText(item, repairs, `${path}[${index}]`));
  return value;
}

export function sanitizePaneTree(value, path = '$', repairs = [], visibleKeys = null) {
  if (typeof value === 'string') {
    const sanitized = path.endsWith('.key') ? elementKey(value) : stripAnsiAndControl(value);
    if (path.endsWith('.key')) visibleKeys?.add(sanitized);
    if (sanitized !== value) repairs.push({ path, before: value, after: sanitized });
    return sanitized;
  }
  if (Array.isArray(value)) return value.map((item, index) => sanitizePaneTree(item, `${path}[${index}]`, repairs, visibleKeys));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sanitizePaneTree(item, `${path}.${key}`, repairs, visibleKeys)]));
}

export function isValidLinkHref(href) {
  if (typeof href !== 'string' || href.length === 0 || href.length > 2048 || !/^[\x21-\x7e]+$/.test(href) || href.includes('@')) return false;
  try {
    const url = new URL(href);
    const allowedScheme = url.protocol === 'https:'
      || (url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1'));
    return allowedScheme && !url.username && !url.password && url.href === href;
  } catch {
    return false;
  }
}

const PHASE_LABELS = Object.freeze({
  discovery: 'Discovery', plan: 'Plan', critic: 'Critic', tdd: 'TDD', verify: 'Verify',
  review: 'Independent review', refutation: 'Independent refutation', report: 'Report',
});
export const PANE_PHASES = Object.freeze(PHASES.map((phase) => Object.freeze([phase, PHASE_LABELS[phase]])));

function phaseLabelFor(row, phase) {
  const round = row.phaseRounds?.[phase];
  let label = PHASE_LABELS[phase] || phase;
  if (phase === 'tdd' && Number.isSafeInteger(round) && round > 0) label = 'TDD fix';
  if (phase === 'tdd' && row.legacyHarden) label = 'Harden (legacy)';
  const model = phase === 'review' ? row.models?.review : phase === 'refutation' ? row.models?.refutation : null;
  const withModel = model && model !== 'unknown' ? `${label} (${model})` : label;
  if (!Number.isSafeInteger(round) || round <= 0) return withModel;
  let suffix = ` · round ${round}`;
  if (LOOP_BOUNDS[phase]) suffix += ` (max ${LOOP_BOUNDS[phase]})`;
  return withModel + suffix;
}

function stateOf(row, phase) {
  if (phase === row.phase && /^(?:error|failed|fail)/i.test(String(row.outcome || ''))) return { glyph: '✗', words: 'ERROR' };
  const words = row.phaseStates?.[phase] || 'not started';
  return { glyph: { running: '●', done: '✓', skipped: '–', 'waiting for arbiter review': '◷' }[words] || '·', words };
}

function phaseLabel(phase) {
  if (phase === 'awaiting_fidelity') return 'Waiting for arbiter review';
  return PANE_PHASES.find(([id]) => id === phase)?.[1] || phase;
}

function formatCount(value) {
  return Number.isFinite(value) ? Math.trunc(value).toLocaleString('en-US').replace(/,/g, ' ') : 'unknown';
}

function knownDetails(row) {
  const details = [];
  const gates = Object.entries(row.gates || {}).filter(([, value]) => value && value !== 'unknown');
  const review = Object.entries(row.review || {}).filter(([, value]) => value && value !== 'unknown');
  if (gates.length) details.push('gates | ' + gates.map(([name, value]) => `${name}: ${value}`).join(' | '));
  if (review.length) details.push('review | ' + review.map(([name, value]) => `${name}: ${value}`).join(' | '));
  return details;
}

// Detail limits are muted notes, never part of the "could not be listed" warning.
function detailLimitLines(Text, snapshot) {
  if (snapshot.discovery === 'unknown' || !Array.isArray(snapshot.detailLimits)) return [];
  return snapshot.detailLimits.map(limit => node(Text, { dimColor: true, wrap: 'wrap' }, limit));
}

function panePrimitives(ui, actions) {
  const { Link } = ui;
  const columns = paneColumns(actions.bodyColumns);
  const Box = (props = {}) => ui.Box(props.flexDirection === 'row' ? { ...props, flexWrap: 'wrap' } : props);
  const repairs = [];
  let textIndex = 0;
  const Text = (props = {}) => ui.Text(Object.hasOwn(props, 'children')
    ? { ...textStyle(props), children: sanitizeRenderedText(props.children, repairs, `$.Text[${textIndex++}].props.children`) }
    : textStyle(props));
  const fixed = (...children) => node(Box, { flexShrink: 0 }, ...children);
  const fixedText = (props, text) => node(Box, { flexShrink: 0, width: Math.min(cellWidth(text), columns) }, node(Text, props, text));
  const control = (props, label, _color = COLORS.action) => drawControl(ui, props, sanitizeRenderedText(label, repairs, `$.control[${props.key}].label`), actions);
  const linked = (props, color = COLORS.link) => node(Box, { flexShrink: 0, backgroundColor: color }, node(Link, props));
  const controlShows = (label) => fitControlLabel(ui, sanitizeRenderedText(label, null), actions).label;
  return { Link, columns, Box, repairs, Text, fixed, fixedText, control, controlShows, linked };
}

const projectOf = (item) => typeof item?.project === 'string' && item.project.trim() && item.project !== 'unknown' ? item.project.trim() : null;
const workCount = (session) => (session.cards?.filter((card) => !card.actors?.length || card.actors.some((actor) => actor.outcome !== 'test-leftover')).length || 0) + (session.actors?.filter((actor) => actor.outcome !== 'test-leftover').length || 0);

function scopePaneSnapshot(snapshot, currentProject, allProjects) {
  const sameProject = (item) => projectOf(item)?.toLowerCase() === currentProject.toLowerCase();
  const candidates = Array.isArray(snapshot.sessions) ? snapshot.sessions : snapshot.rows || [];
  const hidden = allProjects ? [] : candidates.filter((item) => !sameProject(item));
  const hiddenCount = Array.isArray(snapshot.sessions) ? hidden.reduce((count, session) => count + workCount(session), 0) : hidden.filter((row) => row.outcome !== 'test-leftover').length;
  const unattributedCount = Array.isArray(snapshot.sessions)
    ? hidden.filter((session) => !projectOf(session)).reduce((count, session) => count + workCount(session), 0)
    : hidden.filter((row) => !projectOf(row)).length;
  snapshot = Array.isArray(snapshot.sessions)
    ? { ...snapshot, sessions: allProjects ? [...candidates].sort((left, right) => Number(sameProject(right)) - Number(sameProject(left))) : candidates.filter(sameProject) }
    : { ...snapshot, rows: allProjects ? [...candidates].sort((left, right) => Number(sameProject(right)) - Number(sameProject(left))) : candidates.filter(sameProject) };
  return { snapshot, hiddenCount, unattributedCount };
}

function paneAgeText(snapshot, actions) {
  const ageSeconds = (timestamp) => {
    const parsed = Date.parse(timestamp || '');
    if (!Number.isFinite(parsed)) return null;
    return Math.max(0, Math.floor(((Number(actions.now) || Date.now()) - parsed) / 1000));
  };
  const snapshotAge = ageSeconds(snapshot.collectedAt);
  let ageText = 'update time not reported';
  if (snapshotAge !== null) {
    const elapsed = snapshotAge < 60 ? `${snapshotAge} s` : `${Math.floor(snapshotAge / 60)} min`;
    ageText = `updated ${elapsed} ago`;
  }
  return ageText;
}

function stateSegmentLabel(ctx, { buttonKey, label, state, open, onPress, nameWidth }, style) {
    const { control, Text, fixedText, Box } = ctx;
    let labelNode;
    if (onPress) labelNode = control({ key: buttonKey, plain: true, onPress }, `${open ? '▼' : '▶'} ${label} ${state.glyph}`, open ? COLORS.actionOpen : COLORS.action);
    else if (nameWidth) labelNode = node(Text, style, `${label} ${state.glyph}`);
    else labelNode = fixedText(style, `${label} ${state.glyph}`);
    if (nameWidth) labelNode = node(Box, { flexShrink: 0, width: nameWidth }, labelNode);
    return labelNode;
}

function renderStateSegment(ctx, { key, buttonKey, label, state, open = false, onPress = null, nameWidth = null, hideWords = false }) {
    const { Box, fixedText } = ctx;
    const style = ['running', 'ERROR'].includes(state.words) ? { bold: true } : {};
    const labelNode = stateSegmentLabel(ctx, { buttonKey, label, state, open, onPress, nameWidth }, style);
    return node(Box, { key, flexDirection: 'row', columnGap: 1 },
      labelNode,
      hideWords ? null : fixedText(style, stateWords(state)),
    );
}

function formatUsd(value, label) {
    if (Number.isFinite(value)) return `$${value.toFixed(2)}` + (label ? ` (${label})` : '');
    if (typeof value === 'string') return value;
    return 'price unknown';
}

function formatModelUsage(model, value) {
    const cacheWrite = /^openai\//i.test(model) ? '' : ` · cache write ${formatCount(value.cacheWrite)}`;
    return `${model} · input ${formatCount(value.input)}${cacheWrite} · cache read ${formatCount(value.cacheRead)} · output ${formatCount(value.output)} · ${formatUsd(value.usd, value.priceLabel)}`;
}

function unknownPhaseCost(ctx, row, phase) {
  const { Box, Text } = ctx;
  const running = stateOf(row, phase).words === 'running';
  const elapsed = running && row.phaseElapsed?.[phase] ? ` · elapsed ${row.phaseElapsed[phase]}` : '';
  const status = running ? 'waiting for the lane to finish' : 'not reported by this provider';
  return [node(Box, { key: `phase-cost-detail:${row.id}:${phase}` }, node(Text, {}, `cost: ${status}${elapsed}`))];
}

function phaseCostDetail(ctx, row, phase) {
    const { Box, Text } = ctx;
    const cost = row.phaseCosts?.[phase];
    if (!cost) return [];
    if (cost === 'unknown') {
      return unknownPhaseCost(ctx, row, phase);
    }
    const models = Object.entries(cost.models || {}).map(([model, value]) => node(Text, { key: `phase-model:${row.id}:${phase}:${model}`, wrap: 'wrap' }, formatModelUsage(model, value)));
    return [
      ...(models.length ? models : [node(Box, { key: `phase-cost-detail:${row.id}:${phase}` }, node(Text, { wrap: 'wrap' }, `input ${formatCount(cost.input)} · cache write ${formatCount(cost.cacheWrite)} · cache read ${formatCount(cost.cacheRead)} · output ${formatCount(cost.output)} · ${formatUsd(cost.usd, cost.priceLabel)}`))]),
      node(Box, { key: `phase-cost-source:${row.id}:${phase}` }, node(Text, { dimColor: true }, `cost source: ${row.phaseCostSourceKind && row.phaseCostSourceKind !== 'unknown' ? row.phaseCostSourceKind : 'not reported'}`)),
    ];
}

function runningCostStatus(ctx, row) {
  const { Box, Text } = ctx;
  return row.phaseCosts?.[row.phase] === 'unknown' && row.phaseElapsed?.[row.phase]
    ? node(Box, { key: `running-cost:${row.id}`, paddingLeft: 1 }, node(Text, { dimColor: true }, `cost: waiting for the lane to finish · elapsed ${row.phaseElapsed[row.phase]}`))
    : null;
}

function runCostStatus(ctx, row, detailed = false) {
    const { Box, Text } = ctx;
    if (!row.runCost) return null;
    const approximate = row.costApproximate ? ' · cost approximate' : '';
    const missingPrices = (row.runCost.priceUnknownModels?.length
      ? row.runCost.priceUnknownModels
      : Object.entries(row.runCost.models || {}).filter(([, value]) => value.usd === 'price unknown').map(([model]) => model));
    const missingPriceText = missingPrices.length ? ` · missing price for: ${missingPrices.join(', ')}` : '';
    const modelLines = detailed
      ? Object.entries(row.runCost.models || {}).map(([model, value]) => node(Text, { key: `run-model:${row.id}:${model}`, wrap: 'wrap' }, formatModelUsage(model, value)))
      : [];
    return node(Box, { key: `run-cost:${row.id}`, flexDirection: 'column', paddingLeft: 1 },
      node(Text, { dimColor: true, wrap: 'wrap' }, `run total so far: ${formatUsd(row.runCost.usd, row.runCost.priceLabel)}${missingPriceText}${approximate}`),
      ...modelLines,
    );
}

function compactPhaseCost(ctx, cost, phase, key) {
    const { actions, Box, Text } = ctx;
    if (!(Number(actions.bodyColumns) >= 120) || cost === undefined) return null;
    return node(Box, { key: `phase-cost:${key}:${phase}`, flexShrink: 0 }, node(Text, { dimColor: true }, cost === 'unknown' ? '· cost pending' : `· ${formatUsd(cost.usd, cost.priceLabel)}`));
}

function renderCardId(ctx, row) {
    const { fixed, Text } = ctx;
    const id = row.cardId || (/^\d{19}$/.test(String(row.id || '')) ? row.id : null);
    if (!id) return null;
    return fixed(node(Text, { bold: true }, `Card ${id}`));
}

function renderCardLink(ctx, row) {
    const { Box, Link, linked, Text } = ctx;
    if (isValidLinkHref(row.cardUrl)) return node(Box, { key: `card-link:${row.id}`, paddingLeft: 1 }, Link
      ? linked({ href: row.cardUrl, label: 'open card' })
      : node(Text, { underline: true, wrap: 'wrap' }, `open card: ${row.cardUrl}`));
    if (!row.cardUrl && (row.cardId || /^\d{19}$/.test(String(row.id || '')))) {
      return node(Box, { key: `card-link:${row.id}`, paddingLeft: 1 }, node(Text, { dimColor: true, wrap: 'wrap' }, 'open card unavailable: Planka browser URL is not configured'));
    }
    return row.cardUrl ? node(Box, { key: `card-link:${row.id}`, paddingLeft: 1 }, node(Text, { dimColor: true }, 'open card unavailable: card URL is invalid')) : null;
}

function renderOpenDetail(ctx, buttonKey, label, onClose, ...content) {
  const { Box, fixedText, control } = ctx;
  return node(Box, { key: `open-${buttonKey}`, flexDirection: 'column', paddingLeft: 1 },
    node(Box, { key: `open-detail-header:${buttonKey}`, flexDirection: 'row', columnGap: 1 },
      fixedText({ bold: true }, label),
      control({ key: `detail-close:${buttonKey}`, plain: true, onPress: onClose }, 'Close', COLORS.close),
    ),
    ...content,
  );
}

function externalDetails(row) {
  return [
    `phases: n/a (${row.phaseAvailability || 'plain lane'})`,
    row.model && row.model !== 'unknown' ? `model ${row.model}` : null,
    row.activity && row.activity !== 'unknown' ? row.activity : null,
    row.elapsed && row.elapsed !== 'unknown' ? `elapsed ${row.elapsed}` : null,
  ].filter(Boolean).join(' · ');
}

function externalModel(ctx, row) {
  return row.showModel && row.model && row.model !== 'unknown' ? ctx.fixedText({ dimColor: true }, `· ${row.model}`) : null;
}

function externalOpenDetail(ctx, row, data, showCard) {
  const { Text, actions } = ctx;
  const { isExpanded, details, cardId, buttonKey, label, owner } = data;
  return isExpanded && (details || row.title || (showCard && (cardId || row.cardUrl))) ? renderOpenDetail(ctx, buttonKey, `${label} details`, () => actions.toggle(row.id),
    node(Text, { dimColor: true }, `owner: ${owner}`),
    details ? node(Text, { dimColor: true, wrap: 'wrap' }, details) : null,
    showCard ? renderCardLink(ctx, row) : null,
  ) : null;
}

function externalIdentity(ctx, row) {
    const cardId = renderCardId(ctx, row);
    const baseLabel = row.label && row.label !== 'Lane' ? row.label : pathBase(row.worktree) || 'External lane';
    const label = `${baseLabel}${row.roleInferred ? ' (inferred)' : ''}`;
    const isExpanded = ctx.expanded.has(row.id);
    const buttonKey = `detail-toggle:row:${row.id}`;
    return { cardId, label, isExpanded, buttonKey };
}

function externalStatus(row) {
    let outcomeLabel = '● running';
    const failed = /^(?:error|failed|fail)/i.test(String(row.outcome || ''));
    if (failed) outcomeLabel = '⚠ ✗ ERROR';
    else if (row.outcome === 'done') outcomeLabel = '✓ done';
    else if (row.outcome === 'test-leftover') outcomeLabel = `${row.leftoverLabel} · ${row.processCount} ${row.processCount === 1 ? 'process' : 'processes'}`;
    const owner = row.launcherSessionId ? `session ${String(row.launcherSessionId).slice(0, 8)}` : 'session';
    const duration = row.elapsed && row.elapsed !== 'unknown' ? ' · ' + row.elapsed : '';
    const details = externalDetails(row);
    return { outcomeLabel, failed, owner, duration, details };
}

function externalHeader(ctx, row, data, showCard, treeGlyph) {
  const { Box, fixedText, control, actions } = ctx;
  const { cardId, buttonKey, isExpanded, label } = data;
  return node(Box, { flexDirection: 'row', columnGap: 1 },
    treeGlyph ? fixedText({ dimColor: true }, treeGlyph) : null,
    control({ key: buttonKey, plain: true, onPress: () => actions.toggle(row.id) }, `${isExpanded ? '▼' : '▶'} ${label}`, isExpanded ? COLORS.actionOpen : COLORS.action),
    showCard && cardId ? fixedText({ color: COLORS.external }, '·') : null,
    showCard ? cardId : null, externalModel(ctx, row),
  );
}

function showsWord(text, word) {
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^\\p{L}\\p{N}_.-])${escaped}(?:$|[^\\p{L}\\p{N}_.-])`, 'u').test(text);
}

// An external row shows its worktree name at least once, as the pane renders it: no extra line when the fitted
// toggle or a plain-text title line already shows the name as a whole word.
function externalWorktreeLine(ctx, row, data) {
  const base = pathBase(row.worktree);
  if (!base) return null;
  const shown = sanitizeRenderedText(base, null);
  const title = typeof row.title === 'string' && row.title !== data.label ? sanitizeRenderedText(row.title, null) : '';
  if (showsWord(title, shown) || showsWord(ctx.controlShows(`${data.isExpanded ? '▼' : '▶'} ${data.label}`), shown)) return null;
  return node(ctx.Text, { color: COLORS.external, wrap: 'wrap' }, base);
}

function leftoverContext(ctx) {
  const { Text, fixedText } = ctx;
  return { ...ctx, Text: (props) => Text({ ...props, dimColor: true }), fixedText: (props, text) => fixedText({ ...props, dimColor: true }, text) };
}

function renderExternal(ctx, row, indent = 0, showCard = true, treeGlyph = null) {
    const { Box, Text } = ctx;
    const leftover = row.outcome === 'test-leftover';
    if (leftover) ctx = leftoverContext(ctx);
    const shown = leftover ? { ...row, label: row.leftoverLabel } : row;
    const data = { ...externalIdentity(ctx, shown), ...externalStatus(row) };
    const { failed, outcomeLabel, duration, label } = data;
    return node(Box, { key: row.id, flexDirection: 'column', paddingLeft: indent },
      externalHeader(ctx, shown, data, showCard, treeGlyph),
      node(Text, { dimColor: leftover, color: failed ? COLORS.error : COLORS.external, bold: failed || row.outcome === 'running' }, `◇ external · ${outcomeLabel.padEnd(9)}${duration}`),
      row.title && row.title !== label ? node(Text, { color: COLORS.external, wrap: 'wrap' }, row.title) : null,
      externalWorktreeLine(ctx, row, data),
      externalOpenDetail(ctx, row, data, showCard),
    );
}

function queueStatus(queue) {
    const prefix = `queued · position ${queue.position || '?'}`;
    if (queue.waiting?.kind === 'load') return `${prefix} · waiting for load ${queue.waiting.load} / ${queue.waiting.cores}`;
    if (queue.waiting?.kind === 'slot') return `${prefix} · waiting for a free slot ${queue.waiting.active}/${queue.waiting.limit}`;
    return `${prefix} · waiting for earlier runs`;
}

function pilotPhaseButton(ctx, row, selection, phase) {
  const state = stateOf(row, phase);
  const buttonKey = `detail-toggle:stage:${row.id}:${phase}`;
  const hasEvidence = (Boolean(row.inspectors?.[phase]?.summary || row.inspectors?.[phase]?.href) || Object.hasOwn(row.phaseCosts || {}, phase)) && !['not started', 'skipped'].includes(state.words);
  return renderStateSegment(ctx, { key: `phase-state:${row.id}:${phase}`, buttonKey, label: phaseLabelFor(row, phase), state, open: selection === phase, onPress: hasEvidence ? () => ctx.actions.select(row.id, phase) : null });
}

function pilotUsage(ctx, row) {
  const { Text } = ctx;
  return row.usage ? node(Text, { dimColor: true }, `usage | ${Object.entries(row.usage).filter(([, value]) => value !== 'unknown').map(([name, value]) => `${name.replace(/[A-Z]/g, (letter) => ' ' + letter.toLowerCase())}: ${value}`).join(' | ')}`) : null;
}

function pilotTokens(ctx, row) {
  return !row.usage && row.tokens && row.tokens !== 'unknown' && row.tokens !== 'not counted' ? node(ctx.Text, { dimColor: true }, `usage | tokens: ${row.tokens}`) : null;
}

function pilotExpandedLines(ctx, row, isExpanded) {
  const { Text } = ctx;
  return isExpanded ? [
    ...knownDetails(row).map((line) => node(Text, { dimColor: true }, line)),
    pilotUsage(ctx, row), pilotTokens(ctx, row),
    row.activity && row.activity !== 'unknown' ? node(Text, { dimColor: true }, `activity: ${row.activity}`) : null,
    row.watchdog && row.watchdog !== 'unknown' ? node(Text, { dimColor: true }, `watchdog: ${row.watchdog}`) : null,
  ] : [];
}

function pilotInspectorNodes(ctx, row, selection, showStages, inspector) {
  const { actions, Text, Link, linked } = ctx;
  const inspectorButtonKey = selection ? `detail-toggle:stage:${row.id}:${selection}` : null;
  return !selection || !showStages ? [] : [renderOpenDetail(ctx, inspectorButtonKey, PANE_PHASES.find(([phase]) => phase === selection)?.[1] || selection, () => actions.closeView(row.id),
    ...phaseCostDetail(ctx, row, selection),
    ...evidenceLines(Text, inspectorSummary(inspector)),
    Link && isValidLinkHref(inspector?.href) ? linked({ href: inspector.href, label: '[Open report]' }) : null,
  )];
}

function inspectorSummary(inspector) {
  return inspector?.summary || (inspector?.href ? 'A report was recorded.' : '');
}

function pilotRounds(row) {
  return row.criticRounds > 0
    ? `Plan ↔ Critic: ${row.runnerLogTruncated ? 'at least ' : ''}${row.criticRounds} ${row.criticRounds === 1 ? 'round' : 'rounds'}` : null;
}

function pilotHeadings(row) {
  const title = row.title && row.title !== row.id ? row.title : null;
  const current = row.phase && row.phase !== 'unknown' ? phaseLabel(row.phase) : null;
  const queue = row.queue ? queueStatus(row.queue) : null;
  return { title, current, queue };
}

function pilotData(ctx, row, showStages) {
    const { expanded, selected } = ctx;
    const isExpanded = expanded.has(row.id);
    const selection = selected.get(row.id);
    const inspector = selection ? row.inspectors?.[selection.toLowerCase()] : null;
    const phaseKnown = row.phase && row.phase !== 'unknown';
    const visiblePhases = showStages && phaseKnown ? PANE_PHASES : [];
    const stageHeading = row.phaseSource === 'log' ? 'Work stages (from log):' : 'Work stages:';
    const phaseButtons = visiblePhases.map(([phase]) => pilotPhaseButton(ctx, row, selection, phase));
    const rounds = pilotRounds(row);
    const { title, current, queue } = pilotHeadings(row);
    const expandedLines = pilotExpandedLines(ctx, row, isExpanded);
    const inspectorNodes = pilotInspectorNodes(ctx, row, selection, showStages, inspector);
    const lanes = (row.lanes || []).map((lane) => renderExternal(ctx, lane, 1, false));
    const failed = /^(?:error|failed|fail)/i.test(String(row.outcome || ''));
    return { isExpanded, phaseKnown, stageHeading, phaseButtons, rounds, title, current, queue, expandedLines, inspectorNodes, lanes, failed };
}

function pilotHeader(ctx, row, data, showCard) {
  const { Box, Text, control, fixedText, actions } = ctx;
  const { isExpanded, title, current, queue, failed } = data;
  return node(Box, { flexDirection: 'row', flexWrap: 'wrap', columnGap: 1 },
    control({ key: `detail-toggle:row:${row.id}`, plain: true, onPress: () => actions.toggle(row.id) }, `${isExpanded ? '▼' : '▶'} ${row.label || 'Pilot'}`, isExpanded ? COLORS.actionOpen : COLORS.action),
    fixedText({}, '▣ pilot'), showCard ? renderCardId(ctx, row) : null,
    title ? node(Text, { wrap: 'wrap' }, `· ${title}`) : null,
    current ? fixedText({}, `· ${current}`) : null,
    queue ? fixedText({ dimColor: true }, `· ${queue}`) : null,
    failed ? fixedText({ color: COLORS.error, bold: true }, `⚠ ${row.outcome}`) : null,
  );
}

function renderPilot(ctx, row, indent, showCard = true, showStages = true) {
    const { Box, Text, fixedText, actions } = ctx;
    const data = pilotData(ctx, row, showStages);
    const { isExpanded, phaseKnown, stageHeading, phaseButtons, rounds, expandedLines, inspectorNodes, lanes } = data;
    return node(Box, { key: `pilot:${row.id}`, flexDirection: 'column', paddingLeft: indent },
      pilotHeader(ctx, row, data, showCard),
      showCard ? renderCardLink(ctx, row) : null,
      showStages && phaseKnown ? node(Box, { flexDirection: 'row', flexWrap: 'wrap', columnGap: 2, paddingLeft: 1 }, fixedText({ bold: true }, stageHeading), ...phaseButtons) : null,
      runCostStatus(ctx, row),
      runningCostStatus(ctx, row),
      rounds ? node(Box, { paddingLeft: 1 }, node(Text, { dimColor: true }, rounds)) : null,
      ...(showStages ? inspectorNodes : []),
      isExpanded ? renderOpenDetail(ctx, `detail-toggle:row:${row.id}`, `${row.label || 'Pilot'} details`, () => actions.toggle(row.id), ...expandedLines) : null,
      ...lanes,
    );
}

const deepActors = (actors) => (actors || []).flatMap((actor) => [actor, ...deepActors([...(actor.lanes || []), ...(actor.children || [])])]);

function lifecycleStages(pilot) {
  const stages = PANE_PHASES.map(([id]) => ({ id, label: phaseLabelFor(pilot, id), state: stateOf(pilot, id), cost: pilot.phaseCosts?.[id], inspector: pilot.inspectors?.[id] }));
  if (pilot.phaseStates?.awaiting_fidelity && pilot.phaseStates.awaiting_fidelity !== 'not started') stages.push({ id: 'awaiting_fidelity', label: 'Fidelity', state: stateOf(pilot, 'awaiting_fidelity'), cost: pilot.phaseCosts?.awaiting_fidelity, inspector: pilot.inspectors?.awaiting_fidelity });
  return stages;
}

function stageMetadata(ctx, pilot, stage, grid) {
  const { Box, Text, fixedText } = ctx;
  const stateNode = node(Box, { flexShrink: 0, width: grid.state }, node(Text, { bold: ['running', 'ERROR'].includes(stage.state.words) }, stateWords(stage.state)));
  const elapsed = pilot.phaseElapsed?.[stage.id];
  const timeNode = elapsed && elapsed !== 'unknown' ? node(Box, { flexShrink: 0, width: grid.time }, node(Text, { dimColor: true }, `· ${elapsed}`)) : null;
  const costNode = stage.cost && stage.cost !== 'unknown' ? fixedText({ dimColor: true }, `· ${formatUsd(stage.cost.usd, stage.cost.priceLabel)}`) : null;
  return node(Box, { flexDirection: 'row', columnGap: 1 }, stateNode, timeNode, costNode);
}

function stageOpenDetail(ctx, data, stage, buttonKey, report) {
  const { Box, Text, Link, linked, actions } = ctx;
  const { selection, key, pilot } = data;
  return selection === stage.id
    ? node(Box, { key: `stage-detail-indent:${key}:${stage.id}`, paddingLeft: 3 }, renderOpenDetail(ctx, buttonKey, stage.label, () => actions.closeView(key), ...phaseCostDetail(ctx, pilot, stage.id), ...evidenceLines(Text, report), Link && isValidLinkHref(stage.inspector?.href) ? linked({ href: stage.inspector.href, label: '[Open report]' }) : null))
    : null;
}

function lifecycleStageRow(ctx, data, stage, index) {
  const { Box, fixedText, actions } = ctx;
  const { sessionId, card, shown, next, skipped, pilot, grid, selection, key, wideStages, failed, lifecycleLanes } = data;
  const buttonKey = `detail-toggle:stage:${sessionId}:${card.id}:${stage.id}`;
  const hasEvidence = lifecycleStageHasEvidence(stage);
  const isLast = lastLifecycleStage(index, shown, next, skipped);
  const reportFallback = stage.inspector?.href ? 'A report was recorded.' : '';
  const report = stage.inspector?.summary || reportFallback;
  const metadata = stageMetadata(ctx, pilot, stage, grid);
  const openDetail = stageOpenDetail(ctx, data, stage, buttonKey, report);
  return node(Box, { key: `spine-stage:${key}:${stage.id}`, flexDirection: 'column', paddingLeft: 1 },
    node(Box, { flexDirection: 'row', flexWrap: 'wrap', columnGap: 1 },
      fixedText({ dimColor: true }, isLast ? '└' : '├'),
      renderStateSegment(ctx, { key: `stage-state:${sessionId}:${card.id}:${stage.id}`, buttonKey, label: stage.label, state: stage.state, open: selection === stage.id, onPress: hasEvidence ? () => actions.select(key, stage.id) : null, nameWidth: wideStages ? grid.name : null, hideWords: true }),
      wideStages ? metadata : null,
    ),
    wideStages ? null : node(Box, { paddingLeft: 2 }, metadata),
    openDetail,
    lifecycleStageError(ctx, failed, stage, pilot),
    ...lifecycleLanes.filter((lane) => lane.phase === stage.id).map((lane, laneIndex, lanes) => renderExternal(ctx, lane, 2, false, laneIndex === lanes.length - 1 ? '└' : '├')),
  );
}

function lifecycleStageHasEvidence(stage) {
  return (Boolean(stage.inspector?.summary || stage.inspector?.href) || stage.cost !== undefined) && !['not started', 'skipped'].includes(stage.state.words);
}

function lastLifecycleStage(index, shown, next, skipped) {
  return index === shown.length - 1 && !next.length && !skipped.length;
}

function lifecycleStageError(ctx, failed, stage, pilot) {
  return failed && stage.id === pilot.phase ? node(ctx.Text, { color: COLORS.error, bold: true }, `⚠ owner: pilot runner · ${pilot.outcome}`) : null;
}

function lifecycleRoundSummary(ctx, pilot, isExpanded) {
  let roundSummary = null;
  if (isExpanded && pilot.criticRounds > 0) {
    const lowerBound = pilot.runnerLogTruncated ? 'at least ' : '';
    const unit = pilot.criticRounds === 1 ? 'round' : 'rounds';
    roundSummary = node(ctx.Text, { dimColor: true }, `Plan ↔ Critic: ${lowerBound}${pilot.criticRounds} ${unit}`);
  }
  return roundSummary;
}

function lifecycleSummary(ctx, pilot, isExpanded, next, skipped) {
  const { Text } = ctx;
  const nextNames = next.map((stage) => stage.label).join(', ') || 'none';
  const skippedSummary = skipped.length ? ` · skipped: ${skipped.length}` : '';
  const collapsedSummary = !isExpanded && (next.length || skipped.length)
    ? node(Text, { dimColor: true }, ` ├ next: ${nextNames}${skippedSummary}`) : null;
  const roundSummary = lifecycleRoundSummary(ctx, pilot, isExpanded);
  const pilotLabel = pilot.label || 'SDK pilot';
  const known = (value) => typeof value === 'string' && value.trim() !== '' && value !== 'unknown';
  // "starting" only when the run's history is complete; a truncated log may have lost the phase.
  const unknownPhase = pilot.runnerLogTruncated ? 'phase unavailable' : 'starting';
  const currentPhaseLabel = known(pilot.phase) ? phaseLabel(pilot.phase) : unknownPhase;
  return { collapsedSummary, roundSummary, pilotLabel, known, currentPhaseLabel };
}

function lifecycleTree(ctx, card, data, summary) {
  const { Box, Text, control, fixedText, actions } = ctx;
  const { pilot, isExpanded, key, stageRows } = data;
  const { pilotLabel, known, currentPhaseLabel, roundSummary, collapsedSummary } = summary;
  const pilotDetails = isExpanded ? renderOpenDetail(ctx, `detail-toggle:row:${pilot.id}`, `${pilotLabel} details`, () => actions.toggle(pilot.id),
    ...knownDetails(pilot).map((line) => node(Text, { dimColor: true }, line)), roundSummary, renderCardLink(ctx, card),
  ) : null;
  return node(Box, { key, flexDirection: 'column' },
    node(Box, { flexDirection: 'row', flexWrap: 'wrap', columnGap: 1 },
      control({ key: `detail-toggle:row:${pilot.id}`, plain: true, onPress: () => actions.toggle(pilot.id) }, `${isExpanded ? '▼' : '▶'} ${pilotLabel}`, isExpanded ? COLORS.actionOpen : COLORS.action),
      fixedText({}, '▣ pilot'), fixedText({ bold: true }, 'drives the stages below'),
      currentPhaseLabel ? fixedText({}, `· ${currentPhaseLabel}`) : null,
      known(pilot.phaseModel) ? fixedText({ dimColor: true }, `· ${pilot.phaseModel}`) : null,
      known(pilot.elapsed) ? fixedText({ dimColor: true }, `· ${pilot.elapsed}`) : null,
      isExpanded && pilot.route ? fixedText({ dimColor: true }, `· route ${pilot.route}`) : null,
    ),
    pilotDetails, ...stageRows, collapsedSummary, runCostStatus(ctx, pilot, isExpanded), runningCostStatus(ctx, pilot),
    ...(pilot.lanes || []).filter((lane) => lane.phaseAvailability !== 'lifecycle lane').map((lane) => renderExternal(ctx, lane, 1, false)),
  );
}

function renderLifecycle(ctx, card, sessionId, pilot, key, selection) {
  const isExpanded = ctx.expanded.has(pilot.id);
  const stages = lifecycleStages(pilot);
  const shown = isExpanded ? stages : stages.filter((stage) => !['skipped', 'not started'].includes(stage.state.words));
  const skipped = stages.filter((stage) => stage.state.words === 'skipped');
  const next = stages.filter((stage) => stage.state.words === 'not started');
  const lifecycleLanes = (pilot.lanes || []).filter((lane) => lane.phaseAvailability === 'lifecycle lane' && lane.outcome === 'running');
  const failed = /^(?:error|failed|fail)/i.test(String(pilot.outcome || ''));
  const wideStages = ctx.columns >= 120;
  const grid = stageColumns(shown, pilot.phaseElapsed);
  const data = { sessionId, card, shown, next, skipped, pilot, grid, selection, key, wideStages, failed, lifecycleLanes, isExpanded };
  const stageRows = shown.map((stage, index) => lifecycleStageRow(ctx, data, stage, index));
  const summary = lifecycleSummary(ctx, pilot, isExpanded, next, skipped);
  return lifecycleTree(ctx, card, { ...data, stageRows }, summary);
}

function renderCardStages(ctx, card, sessionId) {
    const { selected, Box, fixedText } = ctx;
    // `sdkLifecycle` is the deciding field: lifecycle phases replace, rather than extend, the legacy dev cycle.
    const pilot = deepActors(card.actors).find((actor) => actor.sdkLifecycle === true && ((actor.phase && actor.phase !== 'unknown') || actor.queue || actor.processPid));
    const key = `timeline:${sessionId}:${card.id}`;
    const selection = selected.get(key);
    if (pilot?.queue) return node(Box, { key, paddingLeft: 1 }, fixedText({ dimColor: true }, queueStatus(pilot.queue)));
    if (pilot) {
      return renderLifecycle(ctx, card, sessionId, pilot, key, selection);
    }
    return renderLegacyCardStages(ctx, card, sessionId, pilot, key, selection);
}

function legacyStages(card, pilot) {
    const stages = [];
    appendLegacyPilotStages(stages, pilot);
    appendDevCycleStages(stages, card, pilot);
    return stages;
}

function appendLegacyPilotStages(stages, pilot) {
    if (pilot) for (const [id] of PANE_PHASES) {
      const state = stateOf(pilot, id);
      const inspector = pilot.inspectors?.[id];
      stages.push(legacyPilotStage(pilot, id, state, inspector));
    }
    if (pilot?.phaseStates?.awaiting_fidelity && pilot.phaseStates.awaiting_fidelity !== 'not started') {
      stages.push({ id: 'awaiting_fidelity', label: 'Fidelity', state: stateOf(pilot, 'awaiting_fidelity'), summary: null, href: null });
    }
}

function legacyPilotStage(pilot, id, state, inspector) {
  return { id, label: phaseLabelFor(pilot, id), state, summary: inspector?.summary || (inspector?.href ? 'A report was recorded.' : null), href: inspector?.href, cost: pilot.phaseCosts?.[id] };
}

function devCycleSummary(stage, fixRounds) {
  return stage.id === 'fix' && fixRounds > 0
    ? `${fixRounds} fix ${fixRounds === 1 ? 'round was' : 'rounds were'} requested.` : stage.summary;
}

function appendDevCycleStages(stages, card, pilot) {
    const cycleLabels = { implementation: 'Implementation', review: 'Sol review', refutation: 'Astra refutation', arbiter: 'Decision', fix: 'Fix', merge: 'Merge' };
    for (const stage of pilot ? [] : card.devCycle?.stages || []) {
      const fixRounds = card.devCycle?.fixRounds || 0;
      const summary = devCycleSummary(stage, fixRounds);
      stages.push({ id: `card-${stage.id}`, label: cycleLabels[stage.id] || stage.label, state: { glyph: { running: '●', done: '✓', skipped: '–' }[stage.state] || '·', words: stage.state }, summary });
    }
}

function legacyStageSegment(ctx, card, sessionId, pilot, key, selection, stage) {
      const { Box, actions } = ctx;
      const buttonKey = `detail-toggle:stage:${sessionId}:${card.id}:${stage.id}`;
      const hasEvidence = (Boolean(stage.summary) || stage.cost !== undefined) && !['not started', 'skipped'].includes(stage.state.words) && (!stage.summary || !/^(?:Not reached\.|No summary available\.|decision: recorded|fix requested)$/i.test(stage.summary.trim()));
      return node(Box, { key: `stage-with-cost:${sessionId}:${card.id}:${stage.id}`, flexDirection: 'row', columnGap: 1 },
        renderStateSegment(ctx, { key: `stage-state:${sessionId}:${card.id}:${stage.id}`, buttonKey, label: stage.label, state: stage.state, open: selection === stage.id, onPress: hasEvidence ? () => actions.select(key, stage.id) : null }),
        pilot ? compactPhaseCost(ctx, stage.cost, stage.id, `${sessionId}:${card.id}`) : null,
      );
}

function legacyOpenStage(ctx, pilot, key, openStage, openButtonKey) {
  const { actions, Text, Link, linked } = ctx;
  return openStage ? renderOpenDetail(ctx, openButtonKey, openStage.label, () => actions.closeView(key), ...(pilot ? phaseCostDetail(ctx, pilot, openStage.id) : []), ...evidenceLines(Text, openStage.summary), Link && isValidLinkHref(openStage.href) ? linked({ href: openStage.href, label: '[Open report]' }) : null) : null;
}

function renderLegacyCardStages(ctx, card, sessionId, pilot, key, selection) {
    const { Box, fixedText } = ctx;
    const stages = legacyStages(card, pilot);
    if (!stages.length) return null;
    const segments = stages.map((stage) => legacyStageSegment(ctx, card, sessionId, pilot, key, selection, stage));
    const openStage = stages.find((stage) => stage.id === selection);
    const openButtonKey = openStage ? `detail-toggle:stage:${sessionId}:${card.id}:${openStage.id}` : null;
    return node(Box, { key, flexDirection: 'column', paddingLeft: 1 },
      node(Box, { flexDirection: 'row', flexWrap: 'wrap', columnGap: 2 }, fixedText({ bold: true }, 'Work stages:'), ...segments),
      pilot ? runCostStatus(ctx, pilot) : null,
      pilot ? runningCostStatus(ctx, pilot) : null,
      legacyRoundSummary(ctx, card, pilot),
      legacyOpenStage(ctx, pilot, key, openStage, openButtonKey),
    );
}

function legacyRoundSummary(ctx, card, pilot) {
  return !pilot && (card.devCycle?.rounds > 0 || card.devCycle?.fixRounds > 0)
    ? node(ctx.Text, { dimColor: true }, `review rounds: ${card.devCycle?.rounds || 0} · fix rounds: ${card.devCycle?.fixRounds || 0}`) : null;
}

function renderHierarchyActor(ctx, actor, indent = 1) {
  return node(ctx.Box, { key: `hierarchy:${actor.id}`, flexDirection: 'column' },
    actor.kind === 'pilot' ? renderPilot(ctx, actor, indent, false, false) : renderExternal(ctx, actor, indent, false),
    ...(actor.children || []).map((child) => renderHierarchyActor(ctx, child, indent + 1)),
  );
}

function sessionCard(ctx, session, card, index) {
  const { Box, Text, columns } = ctx;
  return [index ? node(Box, { key: `card-separator:${session.id}:${card.id}`, flexDirection: 'column' }, node(Text, {}, ''), node(Text, { dimColor: true }, '─'.repeat(Math.min(40, columns - 12)))) : null, node(Box, { key: `card:${session.id}:${card.id}`, flexDirection: 'column', paddingLeft: 1 },
    card.waveId ? node(Text, { bold: true }, `Wave ${card.waveId}`) : null,
    card.title && card.title !== card.id ? node(Text, { bold: true, wrap: 'wrap' }, card.title) : node(Text, { bold: true }, `Card ${card.id}`),
    !(card.actors || []).some((actor) => actor.sdkLifecycle === true) ? renderCardLink(ctx, card) : null,
    renderCardStages(ctx, card, session.id),
    ...(card.actors || []).filter((actor) => actor.sdkLifecycle !== true).map((actor) => renderHierarchyActor(ctx, actor, 1)),
  )];
}

function sessionLabelOf(session) {
  const project = session.project && session.project !== 'unknown' ? session.project.trim() : null;
  const name = typeof session.name === 'string' ? session.name.trim() : null;
  const identity = sessionIdentity(session, name, project);
  return project || identity ? ['Session', project, identity].filter(Boolean).join(' · ') : 'Session';
}

function sessionIdentity(session, name, project) {
  return name && (!project || name.toLowerCase() !== project.toLowerCase()) ? name : session.sessionId?.slice(0, 8) || null;
}

// The host gives the pane's window height as props.scroll.bodyRows; there is no props.bodyRows.
function paneBodyRows(event) {
  return event.props?.scroll?.bodyRows;
}

function boundedPaneRows(rows) {
  return Number.isFinite(rows) && rows > 0;
}

export function compactSessionHeader({ Box, Text, fixedText }, session, columns, bounded) {
  const label = sessionLabelOf(session);
  if (bounded) return [node(Box, { key: `session-header:${session.id}` }, fixedText({ bold: true, wrap: 'wrap' }, `═ ${label}`))];
  return [
    node(Box, { key: `session-rule:${session.id}`, flexDirection: 'column' }, node(Text, {}, ''), node(Text, { dimColor: true }, '═'.repeat(Math.min(40, columns - 12)))),
    node(Box, { key: `session-header:${session.id}` }, fixedText({ bold: true, wrap: 'wrap' }, label)),
  ];
}

function paneNodeChildren(tree) {
  return [Array.isArray(tree?.children) ? tree.children : tree?.props?.children].flat().filter((child) => child !== null && child !== undefined);
}

function paneNodeText(tree) {
  if (typeof tree === 'string') return tree;
  return paneNodeChildren(tree).map(paneNodeText).join('');
}

function paneNodeWidth(tree) {
  if (typeof tree === 'string') return cellWidth(tree);
  const props = tree.props || {};
  if (Number.isFinite(props.width)) return props.width;
  const children = paneNodeChildren(tree);
  return paneContentWidth(props, children) + (props.paddingLeft || 0) + (props.paddingRight || 0);
}

function paneColumnGap(props) {
  return props.columnGap ?? props.gap ?? 0;
}

function paneContentWidth(props, children) {
  if (!children.length && typeof props.label === 'string') return cellWidth(props.label);
  const widths = children.map(paneNodeWidth);
  return props.flexDirection === 'row'
    ? widths.reduce((sum, width) => sum + width, 0) + Math.max(0, children.length - 1) * paneColumnGap(props)
    : Math.max(0, ...widths);
}

function paneLeafText(tree, children) {
  if (!children.length && typeof tree.props?.label === 'string') return tree.props.label;
  return children.some((child) => typeof child === 'string') ? paneNodeText(tree) : null;
}

function paneRowRows(children, props, width) {
  let rows = 0, lineWidth = 0, lineHeight = 0, items = 0;
  for (const child of children) {
    const childWidth = paneNodeWidth(child);
    const gap = items ? paneColumnGap(props) : 0;
    if (items && lineWidth + gap + childWidth > width) {
      rows += lineHeight;
      lineWidth = 0;
      lineHeight = 0;
      items = 0;
    }
    lineWidth += (items ? gap : 0) + Math.min(childWidth, width);
    lineHeight = Math.max(lineHeight, paneNodeRows(child, Math.max(1, Math.min(childWidth, width))));
    items += 1;
  }
  return rows + lineHeight;
}

function paneAvailableWidth(props, columns) {
  return Math.max(1, Math.min(columns, props.width || columns) - (props.paddingLeft || 0) - (props.paddingRight || 0));
}

const paneGraphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const paneTextRowsMemo = new Map();

function paneClusterWidths(value) {
  if (/^[\x20-\x7e]*$/.test(value)) return Array.from(value, () => 1);
  return [...paneGraphemes.segment(value)].map(({ segment }) => paneClusterWidth(segment));
}

function paneClusterWidth(cluster) {
  const cells = cellWidth(cluster);
  return /\ufe0f|\u20e3|\u200d|[\u{1f1e6}-\u{1f1ff}]|[\u{1f3fb}-\u{1f3ff}]|\p{Extended_Pictographic}/u.test(cluster)
    ? Math.max(cells, 2) : cells;
}

function paneWrapClusters(state, widths, width) {
  for (const size of widths) {
    if (size > 0 && state.used > 0 && state.used + size > width) {
      state.rows += 1;
      state.used = 0;
    }
    state.used += size;
  }
}

function paneLineRows(line, width) {
  const glyph = { rows: 1, used: 0 }, word = { rows: 1, used: 0 };
  paneWrapClusters(glyph, paneClusterWidths(line), width);
  for (const [index, value] of line.split(' ').entries()) {
    const widths = paneClusterWidths(value);
    const size = widths.reduce((sum, cells) => sum + cells, 0);
    let space = index > 0 ? 1 : 0;
    if (word.used > 0 && word.used + space + size > width) {
      word.rows += 1;
      word.used = 0;
      space = 0;
    }
    paneWrapClusters(word, space ? [space, ...widths] : widths, width);
  }
  // Word breaks drop spaces; hard wrapping can still spend rows displaying those cells.
  return Math.max(glyph.rows, word.rows);
}

export function paneTextRows(text, columns) {
  const width = Math.max(1, columns);
  const key = text.length <= 512 ? `${width}:${text}` : null;
  if (key !== null && paneTextRowsMemo.has(key)) return paneTextRowsMemo.get(key);
  const rows = text.split('\n').reduce((sum, line) => sum + paneLineRows(line, width), 0);
  if (key === null) return rows;
  if (paneTextRowsMemo.size >= 2000) paneTextRowsMemo.clear();
  paneTextRowsMemo.set(key, rows);
  return rows;
}

function paneNodeRows(tree, columns) {
  if (typeof tree === 'string') return paneTextRows(tree, columns);
  const props = tree.props || {};
  const children = paneNodeChildren(tree);
  const width = paneAvailableWidth(props, columns);
  const text = paneLeafText(tree, children);
  if (text !== null) return Math.max(props.height || 0, paneTextRows(text, width));
  const height = props.flexDirection === 'row'
    ? paneRowRows(children, props, width)
    : children.reduce((sum, child) => sum + paneNodeRows(child, width), 0);
  return Math.max(props.height || 0, height);
}

function paneMarkerLabel(names, columns, bodyRows) {
  const prefix = `${names.length} more not shown: `;
  const complete = prefix + names.join(', ');
  // Keep the accepted normal-height discovery list intact; tiny hosts can clip its tail.
  if (bodyRows < 3 || bodyRows > 12 || paneTextRows(complete, columns) <= bodyRows) return complete;
  for (let shown = names.length - 1; shown >= 0; shown -= 1) {
    // An explicit last row keeps the suffix together under both word and glyph wrapping.
    const label = prefix + names.slice(0, shown).join(', ') + `${shown ? '\n' : ''}…+${names.length - shown}`;
    if (paneTextRows(label, columns) <= bodyRows) return label;
  }
  return `${names.length} more not shown: …+${names.length}`;
}

function cutPaneMarker(sessions, kept, marker, columns, bodyRows = Infinity) {
  const names = sessions.slice(kept).flatMap((entry) => entry.names);
  return { kind: 'fixed', node: marker(paneMarkerLabel(names, columns, bodyRows)) };
}

function insertPaneMarker(entries, kept, marker) {
  const output = [];
  let remaining = kept;
  let inserted = false;
  for (const entry of entries) {
    if (entry.kind !== 'session') { output.push(entry); continue; }
    if (remaining > 0) output.push(entry);
    if (!inserted && remaining === 0) { output.push(marker); inserted = true; }
    remaining = Math.max(0, remaining - 1);
  }
  return output;
}

function exhaustedPaneEntries(entries, sessions, marker, bodyRows, columns) {
  let named = entries.filter((entry) => entry.names?.length);
  if (!named.length) return entries;
  let cut, previous;
  do {
    previous = named.length;
    cut = cutPaneMarker(named, 0, marker, columns, bodyRows);
    let used = paneNodeRows(cut.node, columns);
    for (const entry of entries.filter((entry) => entry.kind !== 'session')) {
      used += paneNodeRows(entry.node, columns);
      if (used <= bodyRows) named = named.filter((item) => item !== entry);
    }
  } while (named.length !== previous);
  return [...(named.length ? [cut] : []), ...entries.filter((entry) => entry.kind !== 'session'), ...sessions];
}

export function fitPaneEntries(entries, bodyRows, columns, marker) {
  if (!boundedPaneRows(bodyRows)) return entries;
  const sessions = entries.filter((entry) => entry.kind === 'session');
  const heights = sessions.map((entry) => paneNodeRows(entry.node, columns));
  const fixedRows = entries.filter((entry) => entry.kind !== 'session').reduce((sum, entry) => sum + paneNodeRows(entry.node, columns), 0);
  let height = heights.reduce((sum, rows) => sum + rows, fixedRows);
  if (height <= bodyRows) return entries;
  if (!sessions.length) return exhaustedPaneEntries(entries, sessions, marker, bodyRows, columns);
  let kept = sessions.length;
  let cut;
  do {
    kept -= 1;
    height -= heights[kept];
    cut = cutPaneMarker(sessions, kept, marker, columns);
  } while (kept > 0 && height + paneNodeRows(cut.node, columns) > bodyRows);
  // If fixed/opened content exhausts the budget, discovery names take the first rows.
  // The supported window must still be tall enough for the marker itself.
  if (!kept && height + paneNodeRows(cut.node, columns) > bodyRows) return exhaustedPaneEntries(entries, sessions, marker, bodyRows, columns);
  // Cut sessions stay below every entry, so the host can still scroll to them and open them.
  return [...insertPaneMarker(entries, kept, cut), ...sessions.slice(kept)];
}

function sessionActorNames(actor) {
  const name = actorWorktreeName(actor.worktree);
  return [name || actor.label, ...(actor.lanes || []).flatMap(sessionActorNames), ...(actor.children || []).flatMap(sessionActorNames)].filter(Boolean);
}

function sessionPaneNames(session) {
  const actors = [...(session.actors || []), ...(session.cards || []).flatMap((card) => card.actors || [])];
  const names = actors.flatMap(sessionActorNames);
  return names.length ? names : [sessionLabelOf(session)];
}

// A session the person opened a detail in is never dropped: it counts as a fixed entry.
function holdsOpenDetail(tree) {
  if (!tree || typeof tree !== 'object') return false;
  return String(tree.props?.key || '').startsWith('open-') || paneNodeChildren(tree).some(holdsOpenDetail);
}

function fitPaneTree(tree, sessions, bodyRows, columns, Text) {
  if (!boundedPaneRows(bodyRows) || !Array.isArray(sessions)) return tree;
  const byKey = new Map(sessions.map((session) => [session.id, session]));
  const entries = paneNodeChildren(tree).map((child) => {
    const session = byKey.get(child.props?.key);
    if (!session) return { kind: 'fixed', node: child };
    return { kind: holdsOpenDetail(child) ? 'fixed' : 'session', node: child, names: sessionPaneNames(session) };
  });
  const fitted = fitPaneEntries(entries, bodyRows, columns, (label) => node(Text, { dimColor: true, wrap: 'wrap' }, label));
  const children = fitted.map((entry) => entry.node);
  return Array.isArray(tree.children) ? { ...tree, children } : { ...tree, props: { ...tree.props, children } };
}


function groupPaneWork(ctx) {
  const { snapshot, grouped, Box, Text, columns, fixedText, actions } = ctx;
  if (Array.isArray(snapshot.sessions)) for (const session of snapshot.sessions) {
    const cards = (session.cards || []).flatMap((card, index) => sessionCard(ctx, session, card, index)).filter(Boolean);
    grouped.push(node(Box, { key: session.id, flexDirection: 'column' },
      ...compactSessionHeader({ Box, Text, fixedText }, session, columns, boundedPaneRows(actions.bodyRows)),
      ...cards,
      ...(session.actors || []).map((actor) => renderHierarchyActor(ctx, actor, 1)),
    ));
  }
  if (!Array.isArray(snapshot.sessions)) {
    const waveIds = [...new Set(snapshot.rows.map((row) => row.waveId).filter(Boolean))].sort();
    for (const waveId of waveIds) grouped.push(node(Box, { key: `wave:${waveId}`, flexDirection: 'column' },
      node(Text, { bold: true }, `Wave ${waveId}`),
      ...snapshot.rows.filter((row) => row.waveId === waveId).map((row) => renderPilot(ctx, row, 1)),
    ));
    grouped.push(...snapshot.rows.filter((row) => !row.waveId).map((row) => row.kind === 'external' ? renderExternal(ctx, row) : renderPilot(ctx, row, 0)));
  }
}

function prependPaneErrors(ctx) {
  const { snapshot, grouped, Text } = ctx;
  const allActors = Array.isArray(snapshot.sessions)
    ? snapshot.sessions.flatMap((session) => [...(session.actors || []), ...(session.cards || []).flatMap((card) => deepActors(card.actors))])
    : snapshot.rows || [];
  const pilotErrors = allActors.filter((actor) => actor.kind === 'pilot' && /^(?:error|failed|fail)/i.test(String(actor.outcome || ''))).length;
  const laneErrors = allActors.filter((actor) => actor.kind === 'external' && /^(?:error|failed|fail)/i.test(String(actor.outcome || ''))).length;
  if (pilotErrors || laneErrors) {
    const errorCount = pilotErrors + laneErrors;
    const owners = [];
    if (pilotErrors) owners.push(`${pilotErrors} for the pilot runner`);
    if (laneErrors) owners.push(`${laneErrors} for the session`);
    grouped.unshift(node(Text, { color: COLORS.error, bold: true }, `⚠ ${errorCount} error${errorCount === 1 ? '' : 's'} · ${owners.join(' · ')}`));
  }
}

function suiteWhere(cwd) {
  // The pane is read narrow: show the worktree's own name (what follows `/worktrees/`), not the full path.
    const text = String(cwd ?? '').replaceAll('\\', '/');
    const marker = text.lastIndexOf('/worktrees/');
    return marker >= 0 ? text.slice(marker + '/worktrees/'.length) : text.split('/').filter(Boolean).slice(-2).join('/');
}

function prependSuiteLock(ctx) {
  const { snapshot, grouped, Text } = ctx;
  const suiteLock = snapshot.suiteLock;
  if (suiteLock?.status === 'running') grouped.unshift(node(Text, { bold: true, wrap: 'wrap' }, `Test suite · ${suiteLock.command} · running ${suiteLock.age} · ${suiteWhere(suiteLock.worktree)}`));
  else if (suiteLock?.status === 'stale') grouped.unshift(node(Text, { dimColor: true, wrap: 'wrap' }, `Test suite lock stale · ${suiteLock.command} · started ${suiteLock.age} ago · ${suiteWhere(suiteLock.worktree)}`));
  else if (suiteLock?.status === 'unknown') grouped.unshift(node(Text, { dimColor: true }, 'Test suite lock · status could not be determined'));
}

function renderCollapsedProcesses(ctx, key, label, items) {
    const { expanded, Text, grouped, Box, control, actions, fixedText } = ctx;
    const buttonKey = `detail-toggle:row:${key}`;
    const isExpanded = expanded.has(key);
    const detailLines = items.slice(0, 7).map((item) => node(Text, { dimColor: true, wrap: 'wrap' }, `${item.label}${item.age && item.age !== 'unknown' ? ` · ${item.age}` : ''}`));
    if (items.length > 7) detailLines.push(node(Text, { dimColor: true }, `… ${items.length - 7} more lines`));
    grouped.push(node(Box, { key, flexDirection: 'column' },
      // One row per section: the label once, its meaning beside it (owner #2226: the name was printed twice).
      node(Box, { flexDirection: 'row', columnGap: 1 },
        items.length ? control({ key: buttonKey, plain: true, onPress: () => actions.toggle(key) }, `${isExpanded ? '▼' : '▶'} ${label}`, isExpanded ? COLORS.actionOpen : COLORS.action) : fixedText({}, label),
        node(Text, { dimColor: true, wrap: 'wrap' }, key === 'services'
          ? '· long-lived servers (links, Atrium)'
          : '· Codex servers left after Astra calls, safe to stop'),
      ),
      isExpanded ? renderOpenDetail(ctx, buttonKey, label, () => actions.toggle(key), ...detailLines) : null,
    ));
}

function appendPaneProcesses(ctx) {
  const { snapshot, grouped } = ctx;
  if (grouped.length || snapshot.services?.count || snapshot.helpers?.count) {
    if (snapshot.services?.count) renderCollapsedProcesses(ctx, 'services', `Services (${snapshot.services.count})`, snapshot.services?.items || []);
    appendIdleHelpers(ctx);
  }
  appendProcessAvailability(ctx);
}

function appendIdleHelpers(ctx) {
  const { snapshot } = ctx;
  const oldest = snapshot.helpers?.oldest;
  if (snapshot.helpers?.count) renderCollapsedProcesses(ctx, 'idle-helpers', `Idle helpers (${snapshot.helpers.count}${oldest && oldest !== 'unknown' ? `; oldest ${oldest}` : ''})`, snapshot.helpers?.items || []);
}

function appendProcessAvailability(ctx) {
  const { snapshot, grouped, Text } = ctx;
  const processAvailability = snapshot.collectors?.processes?.availability
    || { status: snapshot.processDiscovery, reason: snapshot.processPartialReason };
  if (processAvailability?.status === 'unknown') grouped.push(node(Text, { dimColor: true }, `The plugin could not list background processes (${processAvailability.reason || 'unavailable on this platform'})`));
  if (processAvailability?.status === 'partial') grouped.push(node(Text, { dimColor: true }, `process list partial (${processAvailability.reason || 'reason unavailable'})`));
}

function appendPartialDiscovery(ctx) {
  const { snapshot, expanded, grouped, Box, Text, control, actions } = ctx;
  if (snapshot.discovery === 'partial') {
    const reasons = discoveryReasons(snapshot);
    if (!reasons.length) reasons.push('reason unavailable');
    const key = 'discovery-detail';
    const isExpanded = expanded.has(key);
    grouped.push(node(Box, { key, flexDirection: 'column' },
      control({ key: `detail-toggle:row:${key}`, plain: true, onPress: () => actions.toggle(key) }, `${isExpanded ? '▼' : '▶'} why`, isExpanded ? COLORS.actionOpen : COLORS.action),
      node(Text, { dimColor: true, wrap: 'wrap' }, `Some running work could not be listed: ${reasons.join('; ')}`),
      isExpanded ? renderOpenDetail(ctx, `detail-toggle:row:${key}`, 'Why some work is missing', () => actions.toggle(key), ...reasons.map((reason) => node(Text, { dimColor: true, wrap: 'wrap' }, reason))) : null,
    ));
  }
}

function discoveryReasons(snapshot) {
    const collectorReason = snapshot.collectors?.work?.availability?.reason;
    return collectorReason ? [collectorReason] : [
      ...(snapshot.cappedScans || []).map((dir) => `scan cap reached: ${dir}`),
      ...(snapshot.scanLimits || []),
      ...(snapshot.unreadableScans || []).map((dir) => `unreadable: ${dir}`),
      ...(snapshot.pathRefusals || []),
    ];
}

function prependRefreshFailure(ctx) {
  const { snapshot, expanded, grouped, Box, Text, control, actions, ageText } = ctx;
  if (snapshot.refreshFailure) {
    const key = 'collector-failure';
    const isExpanded = expanded.has(key);
    grouped.unshift(node(Box, { key, flexDirection: 'column' },
      node(Box, { flexDirection: 'row', flexWrap: 'wrap', columnGap: 1 },
        control({ key: `detail-toggle:row:${key}`, plain: true, onPress: () => actions.toggle(key) }, `${isExpanded ? '▼' : '▶'} details`, isExpanded ? COLORS.actionOpen : COLORS.action),
        node(Text, { dimColor: true }, `${ageText} · last refresh failed, retrying · workflow-toolbox plugin owns the retry`),
      ),
      isExpanded ? renderOpenDetail(ctx, `detail-toggle:row:${key}`, 'Collector failure', () => actions.toggle(key), node(Text, { wrap: 'wrap' }, snapshot.refreshFailure.detail), node(Text, { dimColor: true, wrap: 'wrap' }, `journal: ${snapshot.refreshFailure.journalPath}`)) : null,
    ));
  }
}

function paneLines(ctx) {
  const { snapshot, grouped, Text } = ctx;
  appendHiddenCount(ctx);
  const workAvailability = snapshot.collectors?.work?.availability;
  let unavailableText = 'The workflow-toolbox plugin could not read the running work; it will retry.';
  if (workAvailability?.reason === 'reading…') unavailableText = 'Reading the running work…';
  let lines = grouped;
  if (snapshot.discovery === 'unknown') {
    lines = unknownPaneLines(ctx, workAvailability, unavailableText);
  }
  else if (!grouped.length) lines = [node(Text, { dimColor: true }, 'Nothing running in the background.')];
  return lines;
}

function appendHiddenCount(ctx) {
  const { hiddenCount, unattributedCount, grouped, Text } = ctx;
  if (hiddenCount) grouped.push(node(Text, { dimColor: true }, `${hiddenCount} ${hiddenCount === 1 ? 'item' : 'items'} hidden${unattributedCount ? ` · ${unattributedCount} unattributed` : ''}`));
}

function unknownPaneLines(ctx, workAvailability, unavailableText) {
    const { snapshot, expanded, Box, Text, control, actions } = ctx;
    const detail = workAvailability?.reason || 'collector failed';
    const key = 'collector-failure';
    const isExpanded = expanded.has(key);
    const journal = snapshot.refreshFailure?.journalPath;
    const journalLine = journal ? node(Text, { dimColor: true }, `journal: ${journal}`) : null;
    const details = isExpanded
      ? renderOpenDetail(ctx, `detail-toggle:row:${key}`, 'Collector failure', () => actions.toggle(key), node(Text, { wrap: 'wrap' }, detail), journalLine)
      : null;
    return [node(Box, { key, flexDirection: 'column' },
      node(Box, { flexDirection: 'row', columnGap: 1 },
        node(Text, { dimColor: true }, unavailableText),
        control({ key: `detail-toggle:row:${key}`, plain: true, onPress: () => actions.toggle(key) }, `${isExpanded ? '▼' : '▶'} details`, isExpanded ? COLORS.actionOpen : COLORS.action),
      ),
      details,
    )];
}

function paneTree(ctx, lines) {
  const { actions, allProjects, currentProject, snapshot, ageText, Box, Text, columns, fixedText, control } = ctx;
  const narrow = Number(actions.bodyColumns) < 72;
  let scope = allProjects ? 'Scope: all projects' : `Scope: this project · ${currentProject}`;
  if (narrow) scope = allProjects ? '· all' : `· ${currentProject}`;
  const clock = snapshotClock(snapshot.collectedAt);
  const updateText = [clock ? `Snapshot ${clock}` : null, ageText].filter(Boolean).join(' · ');
  const tree = node(Box, { flexDirection: 'column', width: columns, backgroundColor: COLORS.background },
    node(Box, { flexDirection: 'row', flexWrap: 'wrap', columnGap: narrow ? 1 : 2 },
      fixedText({ bold: true }, 'What is running'),
      fixedText({ dimColor: true }, scope),
      node(Box, { flexGrow: 1 }),
      control({ key: 'project-scope', plain: true, onPress: actions.switchScope }, allProjects ? 'Show this project' : 'Show all projects', allProjects ? COLORS.actionOpen : COLORS.action),
      control({ key: 'close', plain: true, onPress: actions.close }, 'Close', COLORS.close),
    ),
    snapshot.discovery !== 'unknown' ? node(Text, { dimColor: true }, updateText) : null,
    ...detailLimitLines(Text, snapshot), ...lines,
  );
  return tree;
}

function finishPaneTree(ctx, tree) {
  const { repairs, actions, snapshot, columns, Text } = ctx;
  const visibleKeys = new Set();
  const sanitized = sanitizePaneTree(fitPaneTree(tree, snapshot.sessions, actions.bodyRows, columns, Text), '$', repairs, visibleKeys);
  for (const key of actions.buttonHandlers?.keys() || []) if (!visibleKeys.has(key)) actions.buttonHandlers.delete(key);
  if (repairs.length) actions.onRepair?.(repairs);
  return sanitized;
}

export function renderPane(ui, snapshot, expanded, selected, currentProject, allProjects, actions) {
  const primitives = panePrimitives(ui, actions);
  const scoped = scopePaneSnapshot(snapshot, currentProject, allProjects);
  const ageText = paneAgeText(scoped.snapshot, actions);
  const ctx = { ...primitives, ...scoped, expanded, selected, currentProject, allProjects, actions, ageText, grouped: [] };
  groupPaneWork(ctx);
  prependPaneErrors(ctx);
  prependSuiteLock(ctx);
  appendPaneProcesses(ctx);
  appendPartialDiscovery(ctx);
  prependRefreshFailure(ctx);
  const lines = paneLines(ctx);
  return finishPaneTree(ctx, paneTree(ctx, lines));
}

function renderFailurePane(ui, close, error, actions) {
  const detail = stripAnsiAndControl(String(error?.message || error || 'unknown error')).slice(0, 160);
  return node(ui.Box, { flexDirection: 'column', backgroundColor: COLORS.background },
    node(ui.Text, { color: COLORS.text, bold: true }, 'What is running'),
    node(ui.Text, { color: COLORS.error, bold: true, wrap: 'wrap' }, `⚠ The display failed: ${detail}`),
    drawControl(ui, { key: 'close', plain: true, onPress: close }, 'Close', actions),
  );
}

/** @type {import('claude-code').Register} */
function registrationState(options) {
  const paneButtons = new Map();
  const hintButtons = new Map();
  let host = null;
  let open = false;
  let timer = null;
  let snapshot = UNKNOWN_SNAPSHOT;
  let generation = 0;
  let paneObserved = false;
  let missedRenders = 0;
  let closedOnPurpose = false;
  let openedHere = false;
  let paneId = null;
  let pendingPaneId = null;
  let refreshing = false;
  let lastGoodSnapshot = null;
  let ticksToSkip = 0;
  let processRefusalStreaks = new Map();
  let currentProject = null;
  let allProjects = false;
  const expanded = new Set();
  const selected = new Map();
  const pollMs = Number(options?.pollMs) > 0 ? Number(options.pollMs) : 2000;
  const collectorTimeoutMs = Number(options?.collectorTimeoutMs) >= 1000 ? Number(options.collectorTimeoutMs) : COLLECTOR_TIMEOUT_MS;
  const slowRenderMs = Number(options?.slowRenderMs) >= 0 ? Number(options.slowRenderMs) : SLOW_RENDER_THRESHOLD_MS;
  return { paneButtons, hintButtons, host, open, timer, snapshot, generation, paneObserved, missedRenders,
    closedOnPurpose, openedHere, paneId, pendingPaneId, refreshing, lastGoodSnapshot, ticksToSkip,
    processRefusalStreaks, currentProject, allProjects, expanded, selected, pollMs, collectorTimeoutMs, slowRenderMs };
}

function recordRenderEvent(state, kind, detail, viewport) {
    if (!state.host) return;
    const event = JSON.stringify({
      timestamp: new Date().toISOString(),
      kind,
      detail: stripAnsiAndControl(String(detail || '')).slice(0, 240),
      viewport: { columns: viewport?.bodyColumns ?? null, rows: viewport?.bodyRows ?? null },
    });
    // Diagnostics must never become another render failure. The subprocess keeps all file access outside the hook sandbox.
    void state.host.appendJournal(event).catch(() => {});
}

function stopPolling(state, request) {
    if (request !== undefined && request !== state.generation) return;
    state.paneButtons.clear();
    state.generation += 1;
    state.timer?.cancel?.(); state.timer = null; state.open = false; state.paneObserved = false;
}

function failedRefresh(state, nextSnapshot) {
  const { host } = state;
  const detail = nextSnapshot.collectors?.work?.availability?.reason || 'collector failed';
  const refreshFailure = { detail, journalPath: host.collectorJournalPath, failedAt: new Date().toISOString() };
  const event = JSON.stringify({ timestamp: refreshFailure.failedAt, kind: 'collector-failure', detail, pluginVersion: PLUGIN_VERSION });
  void host.appendCollectorJournal(event).catch(() => {});
  state.snapshot = state.lastGoodSnapshot ? { ...state.lastGoodSnapshot, refreshFailure } : { ...nextSnapshot, refreshFailure };
  host.invalidate();
}

function debounceRefusals(state, nextSnapshot) {
  const refusals = Array.isArray(nextSnapshot.pathRefusals) ? nextSnapshot.pathRefusals : [];
  const nextStreaks = new Map();
  const visibleRefusals = refusals.filter((reason) => {
    if (!reason.startsWith('process live actor ')) return true;
    const count = (state.processRefusalStreaks.get(reason) || 0) + 1;
    nextStreaks.set(reason, count);
    return count >= 2;
  });
  state.processRefusalStreaks = nextStreaks;
  if (visibleRefusals.length !== refusals.length) {
    const onlyDebouncedRefusalsMadePartial = nextSnapshot.discovery === 'partial'
      && visibleRefusals.length === 0 && refusals.length > 0 && !nextSnapshot.cappedScans?.length;
    nextSnapshot = { ...nextSnapshot, pathRefusals: visibleRefusals, ...(onlyDebouncedRefusalsMadePartial ? { discovery: 'available' } : {}) };
  }
  return nextSnapshot;
}

async function refresh(state, request = state.generation) {
    if (!state.host || !state.open || request !== state.generation || state.refreshing) return;
    state.refreshing = true;
    const startedAt = Date.now();
    try {
      let nextSnapshot = await state.host.readSnapshot(state.host.paths);
      if (!state.open || request !== state.generation) return;
      if (nextSnapshot.discovery === 'unknown') {
        failedRefresh(state, nextSnapshot);
        return;
      }
      nextSnapshot = debounceRefusals(state, nextSnapshot);
      state.snapshot = nextSnapshot;
      state.lastGoodSnapshot = nextSnapshot;
      state.host.invalidate();
    } finally {
      const duration = Date.now() - startedAt;
      state.ticksToSkip = Math.max(state.ticksToSkip, Math.ceil(duration / state.pollMs) - 1);
      state.refreshing = false;
    }
}

async function closePane(state) {
    if (!state.host) return;
    state.closedOnPurpose = true;
    stopPolling(state);
    const closing = state.host.close({ id: state.paneId || PANE_ID });
    await closing;
}

function startPolling(state, request) {
    state.timer = state.host.every(state.pollMs, async () => {
      if (!state.open || request !== state.generation) {
        stopPolling(state, request);
        return;
      }
      if (state.refreshing) return;
      if (state.ticksToSkip > 0) { state.ticksToSkip -= 1; return; }
      // No render since the last tick is how a pane closed by the host's own cross is noticed. One miss is not
      // that: a tick can land between the end of a collection and the render it asked for.
      if (!state.paneObserved) {
        state.missedRenders += 1;
        if (state.missedRenders >= MISSED_RENDERS_BEFORE_STOP) {
          stopPolling(state, request);
          return;
        }
      } else state.missedRenders = 0;
      state.paneObserved = false;
      await refresh(state, request);
    });
}
// The host renders only a pane that is on screen. A render of ours while polling is stopped, without a
// deliberate close, means the no-render detector was wrong: come back instead of leaving an empty frame.
function rearm(state) {
    const request = state.generation;
    state.open = true;
    state.missedRenders = 0;
    startPolling(state, request);
    void refresh(state, request).catch(() => {});
}

async function showPane(state, focus = true) {
    if (!state.host) return;
    stopPolling(state);
    state.processRefusalStreaks.clear();
    state.closedOnPurpose = false;
    state.openedHere = true;
    state.missedRenders = 0;
    const request = state.generation;
    state.open = true;
    state.allProjects = false;
    state.paneId = nextPaneId();
    await state.host.open({ id: state.paneId, title: 'What is running', ...(focus ? { focus: true } : {}) });
    await refresh(state, request);
    startPolling(state, request);
}

function hostCapabilities($, paths, snapshotFile, layout, collectorTimeoutMs) {
  return {
    paths,
    readSnapshot: (paths) => readSnapshot({ env: { get: async () => snapshotFile }, process: { run: (argv, init) => $.process.run(argv, init) } }, paths, layout, collectorTimeoutMs),
    invalidate: () => $.ui.invalidate('ui.render'),
    open: (pane) => $.ui.open(pane), close: (pane) => $.ui.close(pane), every: (ms, fn) => $.clock.every(ms, fn),
    appendJournal: (line) => $.process.run(['node', '-e', RENDER_JOURNAL_PROGRAM, pathJoin(pathJoin(paths.configDir, 'plugins/data'), 'wt-what-is-running-render.jsonl'), line, String(RENDER_JOURNAL_MAX_BYTES)]),
    collectorJournalPath: pathJoin(pathJoin(paths.stateRoot, 'workflow-toolbox'), 'what-is-running-errors.jsonl'),
    appendCollectorJournal: (line) => $.process.run(['node', '-e', RENDER_JOURNAL_PROGRAM, pathJoin(pathJoin(paths.stateRoot, 'workflow-toolbox'), 'what-is-running-errors.jsonl'), line, String(RENDER_JOURNAL_MAX_BYTES)]),
  };
}

async function startPaneSession(state, options, layout, $, event, next) {
    state.currentProject = pathBase(projectRootOf(event.cwd));
    let snapshotFile;
    try { snapshotFile = await $.env.get('WT_WHAT_IS_RUNNING_SNAPSHOT_FILE'); } catch { snapshotFile = undefined; }
    const paths = await pathsOf($, options, event.cwd);
    paths.testLeftoverLabel = leftoverWording(options);
    state.host = hostCapabilities($, paths, snapshotFile, layout, state.collectorTimeoutMs);
    try { await $.command.register({ name: 'wir', description: 'Open the What is running view' }); }
    catch { await $.ui.log('wt-what-is-running: /wir unavailable'); }
    if (state.pendingPaneId) {
      state.paneId = state.pendingPaneId;
      state.pendingPaneId = null;
      state.openedHere = true;
      recordRenderEvent(state, 'restored-after-reload', "the host rendered this registration's tagged pane before session.start", null);
      rearm(state);
      state.host.invalidate();
    }
    return next(event);
}

function acceptsPaneRender(state, event) {
    const taggedPane = typeof event.requestId === 'string' && event.requestId.startsWith(`${PANE_ID}-`);
    // The fixed id remains an in-process alias for host/test compatibility. Only a tagged id proves to a fresh
    // registration that this session already had our pane; no shared store or ui.open call is involved.
    if (!matchesPaneRequest(state, event, taggedPane)) return false;
    state.paneButtons.clear();
    if (!state.open) {
      if (!state.host && taggedPane) {
        state.pendingPaneId = event.requestId;
        return false;
      }
      // Only the registration that opened this pane may bring it back: another session never adopts it.
      if (!state.host || state.closedOnPurpose) return false;
      if (!state.openedHere) {
        state.paneId = event.requestId;
        state.openedHere = true;
        recordRenderEvent(state, 'restored-after-reload', "the host rendered this registration's tagged pane", event.props);
      } else recordRenderEvent(state, 'rearmed', 'the host rendered the pane after the no-render detector had stopped it', event.props);
      rearm(state);
    }
    return true;
}

function matchesPaneRequest(state, event, taggedPane) {
  return !(event.requestId !== state.paneId && !(state.openedHere && event.requestId === PANE_ID) && !(taggedPane && !state.openedHere));
}

function usablePaneUi(ui, clientButton) {
  return ui?.Box && ui?.Text && (ui?.Button || (ui?.Client && clientButton));
}

function paneActions(state, clientButton, $, event, close) {
  return {
    clientButton, buttonHandlers: state.paneButtons, buttonGeneration: state.generation, close,
    switchScope: () => { state.allProjects = !state.allProjects; $.ui.invalidate('ui.render'); },
    toggle: (id) => { state.expanded.has(id) ? state.expanded.delete(id) : state.expanded.add(id); $.ui.invalidate('ui.render'); },
    select: (id, phase) => { state.selected.get(id) === phase ? state.selected.delete(id) : state.selected.set(id, phase); $.ui.invalidate('ui.render'); },
    closeView: (id) => { state.selected.delete(id); $.ui.invalidate('ui.render'); },
    bodyColumns: event.props?.bodyColumns, bodyRows: paneBodyRows(event),
    onRepair: (repairs) => recordRenderEvent(state, 'repaired-tree', `${repairs.length} string(s); first ${repairs[0].path}`, event.props),
  };
}

async function renderRegisteredPane(state, clientButton, close, $, event, next) {
    const result = await next(event);
    if (!acceptsPaneRender(state, event)) return result;
    state.paneObserved = true;
    let ui;
    try { ui = await $.ui.resolve(event); } catch { return result; }
    if (!usablePaneUi(ui, clientButton)) return result;
    const startedAt = Date.now();
    try {
      const tree = renderPane(ui, state.snapshot, state.expanded, state.selected, state.currentProject, state.allProjects, paneActions(state, clientButton, $, event, close));
      const elapsedMs = Date.now() - startedAt;
      if (elapsedMs > state.slowRenderMs) recordRenderEvent(state, 'slow-render', `${elapsedMs} ms (threshold ${state.slowRenderMs} ms)`, event.props);
      return tree;
    } catch (error) {
      return registeredRenderFailure(state, ui, close, error, clientButton, event);
    }
}

function registeredRenderFailure(state, ui, close, error, clientButton, event) {
  recordRenderEvent(state, 'render-throw', error?.message || error || 'unknown error', event.props);
  state.paneButtons.clear();
  return renderFailurePane(ui, close, error, { clientButton, buttonHandlers: state.paneButtons, buttonGeneration: state.generation, bodyColumns: event.props?.bodyColumns });
}

async function renderPromptHint(state, clientButton, show, $, event, next) {
    state.hintButtons.clear();
    const result = await next(event);
    let ui;
    try { ui = await $.ui.resolve(event); } catch { return result; }
    if (!ui?.Box || (!ui?.Button && !(ui?.Client && clientButton))) return result;
    return node(ui.Box, { flexDirection: 'row' }, result,
      drawControl(ui, { key: 'wt-wir-open', plain: true, onPress: () => show() }, 'what is running', { clientButton, buttonHandlers: state.hintButtons }));
}

/** @type {import('claude-code').Register} */
export const registerWithLayout = (on, options, layout, clientButton) => {
  const state = registrationState(options);
  const close = () => closePane(state);
  const show = (focus = true) => showPane(state, focus);
  on('session.start', ($, event, next) => startPaneSession(state, options, layout, $, event, next));
  // /wir answers itself: no downstream command.run hook serves it.
  on('command.run', { command: 'wir' }, async () => {
    await show();
    return { text: 'What is running: opened.' };
  });
  on('ui.render', { component: 'Pane' }, ($, event, next) => renderRegisteredPane(state, clientButton, close, $, event, next));
  on('ui.render', { component: 'PromptHint' }, ($, event, next) => renderPromptHint(state, clientButton, show, $, event, next));
  on('ui.message', async (_$, event, next) => {
    const onPress = event.data?.pressed === true && (state.paneButtons.get(event.element) || state.hintButtons.get(event.element));
    if (onPress) await onPress();
    return next(event);
  });
};

/** @type {import('claude-code').Register} */
export const register = (on, options) => registerWithLayout(on, options, WORKFLOW_TOOLBOX_LAYOUT);
