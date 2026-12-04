import { createHash } from 'node:crypto';

// Synthetic versions of the session, lifecycle, process and legacy-row builders used by the pane tests.
export const NOW = Date.parse('2026-09-12T12:30:00Z');
export const phases = ['discovery', 'plan', 'critic', 'tdd', 'verify', 'review', 'refutation', 'report', 'awaiting_fidelity'];
export const component = (name) => (props = {}) => ({ name, props });
export const clientButton = (_ui, key, label, color, backgroundColor) => ({ name: 'Client', props: { key, label, color, backgroundColor } });
export const serialize = (value) => JSON.parse(JSON.stringify(value, (_key, item) => typeof item === 'function' ? '[function]' : item));
export function components(client = false, link = true) {
  return { Box: component('Box'), Text: component('Text'), Button: component('Button'),
    ...(link ? { Link: component('Link') } : {}), ...(client ? { Client: component('Client') } : {}) };
}
export function empty(extra = {}) {
  return { discovery: 'available', rows: [], collectedAt: '2026-09-12T12:29:45Z',
    services: { count: 0, items: [] }, helpers: { count: 0, items: [] }, ...extra };
}
export function lane(extra = {}) {
  return { id: 'lane:one', kind: 'external', project: 'project', label: 'Lane', worktree: '/workspace/project/worktrees/synthetic-lane',
    title: 'Synthetic task', outcome: 'running', model: 'synthetic-model', activity: 'writing', elapsed: '2 min',
    launcherSessionId: 'session-synthetic', phaseAvailability: 'plain lane', cardId: '1234567890123456789', ...extra };
}
export function cost(extra = {}) {
  return { input: 1000, output: 20, cacheWrite: 30, cacheRead: 40, usd: 0.125, priceLabel: 'estimate',
    models: { 'openai/synthetic': { input: 1000, output: 20, cacheRead: 40, usd: 'price unknown' },
      'synthetic-model': { input: 1000, output: 20, cacheRead: 40, cacheWrite: 30, usd: 0.125 } }, ...extra };
}
export function pilot(extra = {}) {
  return { id: 'pilot:one', kind: 'pilot', project: 'project', label: 'Synthetic pilot', title: 'Synthetic card', phase: 'review',
    outcome: 'running', cardId: '1234567890123456789', cardUrl: 'https://boards.example.test/cards/synthetic', waveId: 'synthetic-wave',
    phaseStates: Object.fromEntries(phases.map((phase, i) => [phase, ['done', 'running', 'skipped', 'not started', 'waiting for arbiter review'][i % 5]])),
    inspectors: Object.fromEntries(phases.map(phase => [phase, { summary: '# Evidence\n- **Synthetic** finding\nDetails.', href: 'https://reports.example.test/report' }])),
    phaseCosts: Object.fromEntries(phases.map((phase, i) => [phase, i % 2 ? 'unknown' : cost()])),
    phaseElapsed: Object.fromEntries(phases.map(phase => [phase, '2 min'])), phaseRounds: { tdd: 2, review: 1, critic: 2 },
    phaseCostSourceKind: 'usage', models: { review: 'synthetic-review', refutation: 'synthetic-refutation' }, runCost: cost(),
    criticRounds: 2, costApproximate: true, phaseSource: 'log', gates: { lint: 'pass' }, review: { decision: 'approved' },
    usage: { inputTokens: 100, outputTokens: 'unknown' }, activity: 'reviewing', watchdog: 'alive', lanes: [lane()], ...extra };
}
export function session(extra = {}) {
  return { id: 'session:one', sessionId: 'synthetic-session', name: 'Synthetic session', project: 'project', actors: [],
    cards: [{ id: 'synthetic-card', title: 'Synthetic card', waveId: 'synthetic-wave', cardUrl: 'https://boards.example.test/cards/synthetic',
      actors: [pilot({ sdkLifecycle: true, route: 'FULL', phaseModel: 'synthetic-model', elapsed: '3 min', lanes: [
        lane({ phaseAvailability: 'lifecycle lane', phase: 'discovery' }), lane({ id: 'lane:plain' }),
      ] })] }], ...extra };
}
function baseCases() {
  return [
    ['empty', empty()], ['legacy', empty({ rows: [pilot(), lane({ roleInferred: true, showModel: true })] })],
    ['sessions', empty({ sessions: [session(), session({ id: 'session:other', project: 'other', name: 'other' }), session({ id: 'session:unknown', project: 'unknown', name: '' })] })],
    ['legacy-cycles', empty({ sessions: [session({ cards: [{ id: '1234567890123456789', actors: [lane({ children: [lane({ id: 'child' })] })], devCycle: {
      rounds: 2, fixRounds: 1, stages: ['implementation', 'review', 'refutation', 'arbiter', 'fix', 'merge', 'custom'].map((id, i) => ({ id, label: id, state: ['running', 'done', 'skipped', 'not started'][i % 4], summary: 'Synthetic evidence' })),
    } }, { id: 'second', actors: [] }] })] })],
    ['errors', empty({ rows: [pilot({ outcome: 'failed', phaseStates: {}, tokens: '200', usage: null, waveId: null }), lane({ outcome: 'done' }), lane({ id: 'lane:failed', outcome: 'error', model: 'unknown', elapsed: 'unknown', cardUrl: 'bad' })] })],
    ['partial', empty({ discovery: 'partial', pathRefusals: ['Synthetic refusal'], scanLimits: ['Synthetic limit'], cappedScans: ['synthetic'], unreadableScans: ['synthetic'], detailLimits: ['Synthetic detail cap'], processDiscovery: 'partial' })],
    ['unknown', empty({ discovery: 'unknown', collectors: { work: { availability: { reason: 'Synthetic failure' } } }, refreshFailure: { detail: 'Synthetic failure', journalPath: '/workspace/synthetic-journal' } })],
    ['reading', empty({ discovery: 'unknown', collectors: { work: { availability: { reason: 'reading…' } } } })],
    ['processes', empty({ services: { count: 9, items: Array.from({ length: 9 }, (_, i) => ({ label: `Synthetic service ${i}`, age: i ? 'unknown' : '2 min' })) }, helpers: { count: 1, oldest: '3 min', items: [{ label: 'Synthetic helper', age: '3 min' }] } })],
    ['retry', empty({ refreshFailure: { detail: 'Synthetic failure', journalPath: '/workspace/synthetic-journal' }, processDiscovery: 'unknown', suiteLock: { status: 'unknown' } })],
    ['stale-lock', empty({ suiteLock: { status: 'stale', command: 'pnpm test', age: '2 min', worktree: 'C:\\workspace\\worktrees\\synthetic' } })],
    ['running-lock', empty({ suiteLock: { status: 'running', command: 'pnpm test', age: '2 min', worktree: '/workspace/project' } })],
    ['collector-partial', empty({ discovery: 'partial', collectors: { work: { availability: { reason: 'Synthetic reason' } }, processes: { availability: { status: 'unknown', reason: 'Synthetic reason' } } } })],
    ['minimal', { discovery: 'partial', rows: [{ id: 'minimal', kind: 'external', project: 'project' }], collectedAt: 'invalid' }],
  ];
}
function variantCases() {
  return ['load', 'slot', 'earlier'].map(kind => [`queue-${kind}`, empty({ sessions: [session({ cards: [{ id: 'queued', actors: [pilot({ sdkLifecycle: true, queue: { position: 2, waiting: { kind, load: 3, cores: 8, active: 2, limit: 2 } } })] }] })] })]).concat([
    ['legacy-queue', empty({ rows: [pilot({ queue: { waiting: { kind: 'slot' } }, phase: 'unknown', waveId: null })] })],
    ['minimal-pilot', empty({ rows: [pilot({ phase: null, waveId: null, phaseCosts: {}, runCost: null, inspectors: {}, criticRounds: 0, usage: null, tokens: 'not counted' })] })],
    ['legacy-harden', empty({ rows: [pilot({ legacyHarden: true, criticRounds: 1, runnerLogTruncated: true, runCost: cost({ priceUnknownModels: ['synthetic-model'] }) })] })],
    ['sdk-starting', empty({ sessions: [session({ cards: [{ id: 'starting', actors: [pilot({ sdkLifecycle: true, phase: 'unknown', processPid: 123, runnerLogTruncated: true, phaseStates: {}, phaseCosts: {}, inspectors: {} })] }] })] })],
    ['sanitize', empty({ rows: [lane({ title: '\u001b[31mSynthetic [title]\u0000', cardUrl: 'https://boards.example.test/cards/synthetic' })] })],
  ]);
}
export function renderCases() {
  const cases = [];
  for (const [name, snapshot] of [...baseCases(), ...variantCases()]) {
    for (const width of [30, 40, 70, 160]) for (const client of [false, true]) for (const expanded of [false, true]) {
      cases.push({ name: `${name}/${width}/${client ? 'client' : 'native'}/${expanded ? 'expanded' : 'closed'}`, snapshot, width, client, expanded, all: expanded });
    }
  }
  return cases.concat(detailCases());
}
function detailCases() {
  const cases = [];
  for (const phase of phases) for (const sdk of [false, true]) {
    cases.push({ name: `detail/${sdk ? 'sdk' : 'legacy'}/${phase}`, snapshot: empty(sdk ? { sessions: [session()] } : { rows: [pilot({ phaseStates: Object.fromEntries(phases.map(id => [id, 'running'])) })] }),
      width: 160, client: true, expanded: true, all: true, phase, sdk });
  }
  return cases;
}
export function renderCase(hooks, fixture) {
  const repairs = [], calls = [], renders = createHash('sha256'), buttons = new Map([['invisible', () => {}]]);
  const expanded = fixture.expanded ? new Set(['pilot:one', 'lane:one', 'lane:failed', 'lane:plain', 'services', 'idle-helpers', 'collector-failure', 'discovery-detail']) : new Set();
  const selected = fixture.phase ? new Map([[fixture.sdk ? 'timeline:session:one:synthetic-card' : 'pilot:one', fixture.phase]]) : new Map();
  const actions = { now: NOW, bodyColumns: fixture.width, buttonHandlers: buttons, buttonGeneration: 4,
    ...(fixture.client ? { clientButton } : {}), onRepair: value => repairs.push(value),
    ...Object.fromEntries(['toggle', 'select', 'closeView', 'switchScope', 'close'].map(name => [name, (...args) => calls.push([name, ...args])])) };
  const ui = Object.fromEntries(Object.entries(components(fixture.client, fixture.width !== 40)).map(([name, build]) => [name, props => {
    renders.update(JSON.stringify(serialize([name, props])) + '\n'); return build(props);
  }]));
  const tree = hooks.renderPane(ui, fixture.snapshot, expanded, selected, 'project', fixture.all, actions);
  for (const [key, press] of buttons) { calls.push(['press', key]); press(); }
  return serialize({ tree, repairs, calls, renderTrace: renders.digest('hex'), buttons: [...buttons.keys()] });
}
