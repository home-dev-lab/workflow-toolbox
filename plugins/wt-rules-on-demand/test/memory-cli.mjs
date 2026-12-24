import { format } from 'node:util';
import { basename, dirname, join } from 'node:path';
import promises from 'node:fs/promises';
import { memoryFs } from './memory-host.mjs';
import { complianceReport } from '../scripts/compliance-report-lib.mjs';
import { main as reconcile } from '../scripts/serve-verdict-reconcile.mjs';
import { measureInputs } from '../scripts/quality-check.mjs';
import { runScript as scriptRun } from './script-run.mjs';

function eviction(plan) {
  const store = JSON.parse(memoryFs.readFileSync(plan.storePath, 'utf8'));
  const session = store.sessions[plan.sessionId], context = session.contexts[plan.key];
  delete session.contexts[plan.key];
  memoryFs.writeFileSync(join(plan.quality, plan.name), JSON.stringify({ format: 2, key: 'sessions',
    archivedAt: '2026-10-01T10:01:00.000Z', value: [{ sessionId: plan.sessionId,
      first: session.first, last: session.last, key: plan.key, context }] }));
  memoryFs.writeFileSync(plan.storePath, JSON.stringify(store));
}

function raceReads(env) {
  const read = promises.readFile, list = promises.readdir;
  const plan = env.ROD_EVICT_BETWEEN_READS && JSON.parse(env.ROD_EVICT_BETWEEN_READS);
  let evicted = false;
  const once = () => { if (!evicted) { evicted = true; eviction(plan); } };
  promises.readFile = async (file, ...args) => {
    if (plan?.moment === 'before-store-read' && file === plan.storePath) once();
    return read(file, ...args);
  };
  promises.readdir = async (file, ...args) => {
    const entries = await list(file, ...args);
    if (plan?.moment === 'after-first-listing' && file === plan.quality) once();
    return entries;
  };
  return () => { promises.readFile = read; promises.readdir = list; };
}

async function dispatch(script, args, env, log, error) {
  if (basename(script) === 'compliance-report.mjs') return complianceReport({ args, env,
    cwd: dirname(env.CLAUDE_CONFIG_DIR), log, error, exit: (code) => { throw new Error(`exit ${code}`); } });
  if (basename(script) === 'serve-verdict-reconcile.mjs') return reconcile(args);
  if (basename(script) === 'rollback-check.mjs') {
    const run = await scriptRun(new URL(script, 'file://'), args, { env,
      cwd: dirname(env.CLAUDE_CONFIG_DIR), now: () => new Date('2026-10-01T10:00:00Z') });
    if (run.stdout) log(run.stdout.trimEnd());
    if (run.stderr) error(run.stderr.trimEnd());
    return run.status;
  }
  if (basename(script) !== 'quality-reader.mjs') throw new Error(`unprovided command ${script}`);
  const inputs = await measureInputs([args[0]], [], args[1]);
  const contexts = Object.values(inputs.store.profiles[0].sessions).flatMap((session) => Object.values(session.contexts ?? {}));
  log(JSON.stringify({ deliveries: contexts.reduce((n, ctx) => n + (ctx.complianceInjected?.length ?? 0), 0),
    triggerErrors: contexts.reduce((n, ctx) => n + (ctx.triggerErrors?.length ?? 0), 0), unreadableArchives: inputs.store.unreadableArchives }));
  return 0;
}

export async function runScript(script, args, { env } = {}) {
  const stdout = [], stderr = [], originalLog = console.log, originalError = console.error;
  const log = (...parts) => stdout.push(format(...parts) + '\n');
  const error = (...parts) => stderr.push(format(...parts) + '\n');
  const restore = raceReads(env);
  const { syncBuiltinESMExports } = await import('node:module');
  syncBuiltinESMExports();
  console.log = log; console.error = error;
  try {
    const status = await dispatch(script, args, env, log, error);
    return { status: status ?? 0, stdout: stdout.join(''), stderr: stderr.join('') };
  } finally {
    console.log = originalLog; console.error = originalError; restore(); syncBuiltinESMExports();
  }
}
