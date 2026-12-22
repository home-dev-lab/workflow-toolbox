import { register, resetForSelftest } from '../hooks/hooks.js';

const HARD_PATTERN = '[a-y]{1,40}[a-y]{1,40}[Q]\\d+[Z]';
export const hardRule = `---\non-demand:\n  triggers:\n    - kind: 'tool'\n      tool: '^Bash$'\n      input-regex: '${HARD_PATTERN}'\n    - kind: 'prompt'\n      regex: '${HARD_PATTERN}'\n  compliance:\n    kind: 'none'\n    reason: 'fixture'\n---\nSynthetic instruction.\n`;
export const guardRule = `---\non-demand:\n  triggers:\n    - kind: 'tool'\n      tool: '^Bash$'\n      unconditional: 'true'\n      before-first-act: 'true'\n    - kind: 'prompt'\n      regex: 'abc'\n  compliance:\n    kind: 'none'\n    reason: 'fixture'\n---\nGuard text.\n`;
export const checkRule = `---\non-demand:\n  triggers:\n    - kind: 'tool'\n      tool: '^Bash$'\n      unconditional: 'true'\n  compliance:\n    kind: 'check'\n    check: 'agent-model'\n---\nCheck text.\n`;
const subject = 'abcdefghijklmnopqrstuvwxy'.repeat(700).slice(0, 1536);
export const heavy = (count) => [guardRule, ...Array.from({ length: count }, () => hardRule)];
export const events = [
  ['tool.call', { tool: 'Bash', command: subject, input: { command: subject } }],
  ['prompt.submit', { text: subject }],
];

function syntheticHost(rules, logs, store, sleep) {
  const files = rules.map((text, i) => ({ kind: 'file', name: `r${i}.md`, text }));
  return {
    env: { get: async (key) => key === 'CLAUDE_CONFIG_DIR' ? '/synthetic-config' : undefined },
    fs: {
      list: async (dir) => dir === '/synthetic-config/rules-on-demand' ? files : [],
      read: async (path) => files[Number(/r(\d+)\.md$/.exec(path)[1])].text,
      stat: async (path) => ({ kind: 'file', size: 100, realPath: path }),
    },
    ui: { log: async (message) => { logs.push(String(message)); } },
    session: { id: async () => 'synthetic-session', messages: async () => [{ role: 'assistant' }] },
    store: { get: async (key) => store.get(key), set: async (key, value) => store.set(key, value) },
    model: { classify: async () => 'followed' },
    ...(sleep ? { clock: { sleep } } : {}),
  };
}

export function build({ rules, clock = () => Promise.resolve(), budgetClock = () => 0 }) {
  resetForSelftest();
  const handlers = new Map(), store = new Map(), logs = [];
  let sleeps = 0;
  register((name, handler) => handlers.set(name, handler), { enabled: true }, budgetClock);
  const sleep = clock && ((ms) => { sleeps++; return clock(ms); });
  const $ = syntheticHost(rules, logs, store, sleep);
  return async (name, args) => {
    let result, error;
    try { result = await handlers.get(name)($, { cwd: '/synthetic-project', ...args }, async (event) => ({ context: event.context ?? null })); }
    catch (caught) { error = caught; }
    return { result, error, sleeps, logs, store };
  };
}

export async function withSteppingNow(run) {
  const RealDate = Date;
  let tick = 1790848800000;
  globalThis.Date = class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [tick])); }
    static now() { return (tick += 60); }
  };
  try { return await run(); } finally { globalThis.Date = RealDate; }
}
