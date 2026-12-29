import { register, resetForSelftest } from '../hooks/hooks.js';

export const body = 'Synthetic instruction.';
export const source = (field = '', compliance = 'kind: none\n    reason: fixture') => `---
${field}on-demand:
  triggers:
    - kind: tool
      tool: '^Read$'
      unconditional: true
      before-first-act: true
  compliance:
    ${compliance}
---
${body}
`;
export function fixture(rules = { 'sample.md': source() }) {
  resetForSelftest();
  const handlers = new Map(), store = new Map(), logs = [];
  let acts = 0;
  register((name, handler) => handlers.set(name, handler), { enabled: true });
  const $ = {
    env: { get: async (name) => name === 'CLAUDE_CONFIG_DIR' ? '/synthetic-config' : undefined },
    fs: {
      list: async (path) => path === '/synthetic-config/rules-on-demand' ? Object.keys(rules).map((name) => ({ kind: 'file', name })) : [],
      read: async (path) => rules[path.split('/').at(-1)],
      stat: async (path) => ({ kind: 'file', size: rules[path.split('/').at(-1)]?.length ?? 0, realPath: path }),
    },
    session: { root: async () => '/synthetic-project', id: async () => 'synthetic-session', messages: async () => [] },
    store: { get: async (key) => structuredClone(store.get(key)), set: async (key, value) => { store.set(key, structuredClone(value)); } },
    ui: { log: async (message) => { logs.push(message); } },
  };
  const call = (event = {}, next = async () => { acts++; return { value: 'result', context: ['original'] }; }) =>
    handlers.get('tool.call')($, { tool: 'Read', cwd: '/synthetic-project', ...event }, next);
  // What the store holds for the main context: served, suppressed, governed acts and opened compliance windows.
  const recorded = () => {
    const ctx = Object.values(store.get('sessions')?.['synthetic-session']?.contexts ?? {})[0] ?? {};
    const total = Object.values(store.get('served') ?? {}).reduce((sum, item) => sum + item.count, 0);
    return { total, served: ctx.served ?? {}, suppressed: ctx.suppressedCap ?? {}, acts: (ctx.governedActs ?? []).length,
      windows: (ctx.complianceInjected ?? []).length };
  };
  return { $, store, logs, call, recorded, acts: () => acts };
}

export const deferred = () => {
  let resolve;
  const promise = new Promise((yes) => { resolve = yes; });
  return { promise, resolve };
};
