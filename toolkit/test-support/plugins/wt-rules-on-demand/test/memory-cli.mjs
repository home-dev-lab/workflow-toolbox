// The store readers' command lines, run in this process over the files memory-host.mjs holds. Same arguments and same
// result as in-process-cli.mjs, whose worker thread would open files of its own.
import { readFileSync, writeFileSync } from 'node:fs';
import promises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { format } from 'node:util';
import { complianceReport } from '../scripts/compliance-report-lib.mjs';
import { measureInputs } from '../scripts/quality-check.mjs';
import { main as reconcile } from '../scripts/serve-verdict-reconcile.mjs';
import { withFakeDate } from './fake-date.mjs';
import { runScript as evaluate } from './script-run.mjs';

// What the hook does when it evicts one context: out of the store file, into a new archive.
function evict({ storePath, quality, name, sessionId, key }) {
  const store = JSON.parse(readFileSync(storePath, 'utf8'));
  const session = store.sessions[sessionId], context = session.contexts[key];
  delete session.contexts[key];
  writeFileSync(join(quality, name), JSON.stringify({ format: 2, key: 'sessions', archivedAt: '2026-10-01T10:01:00.000Z',
    value: [{ sessionId, first: session.first, last: session.last, key, context }] }));
  writeFileSync(storePath, JSON.stringify(store));
}

// The race of fixtures/evict-between-reads.mjs: one eviction at the moment the plan names. Returns its removal.
function raceReads(plan) {
  if (!plan) return () => {};
  const { readFile, readdir } = promises;
  let evicted = false;
  const at = (moment, path, target) => {
    if (evicted || plan.moment !== moment || resolve(String(path)) !== resolve(target)) return;
    evicted = true;
    evict(plan);
  };
  promises.readFile = async (path, ...rest) => { at('before-store-read', path, plan.storePath); return readFile(path, ...rest); };
  promises.readdir = async (path, ...rest) => {
    const listing = await readdir(path, ...rest);
    at('after-first-listing', path, plan.quality);
    return listing;
  };
  syncBuiltinESMExports();
  return () => { Object.assign(promises, { readFile, readdir }); syncBuiltinESMExports(); };
}

async function qualityCounts([configDir, measuresDir]) {
  const { store } = await measureInputs([configDir], [], measuresDir);
  const contexts = Object.values(store.profiles[0].sessions).flatMap((session) => Object.values(session.contexts ?? {}));
  const count = (field) => contexts.reduce((sum, context) => sum + (context[field]?.length ?? 0), 0);
  console.log(JSON.stringify({ deliveries: count('complianceInjected'), triggerErrors: count('triggerErrors'), unreadableArchives: store.unreadableArchives }));
}

const commands = {
  'compliance-report.mjs': (_path, args, env, cwd) => complianceReport({ args, env, cwd, log: console.log, error: console.error, exit: (code) => code }),
  'serve-verdict-reconcile.mjs': (_path, args) => reconcile(args),
  'quality-reader.mjs': (_path, args) => qualityCounts(args),
  'rollback-check.mjs': async (path, args, env, cwd) => {
    const run = await evaluate(pathToFileURL(path), args, { env, cwd, now: () => new Date() });
    if (run.stdout) console.log(run.stdout.trimEnd());
    if (run.stderr) console.error(run.stderr.trimEnd());
    return run.status;
  },
};

// Console and environment as the command sees them; both are the test's own again afterwards.
async function captured(env, run) {
  const { log, error } = console, previous = process.env, out = { stdout: '', stderr: '' };
  console.log = (...parts) => { out.stdout += `${format(...parts)}\n`; };
  console.error = (...parts) => { out.stderr += `${format(...parts)}\n`; };
  process.env = env;
  try { out.status = await run() ?? 0; }
  catch (failure) { out.status = 1; out.stderr += `${failure.stack}\n`; }
  finally { Object.assign(console, { log, error }); process.env = previous; }
  return out;
}

export async function runScript(path, args, { env, clockMs = 1790848800000 }) {
  const command = commands[basename(path)];
  if (!command) throw new Error(`memory-cli: this helper does not provide ${path}`);
  const restore = raceReads(env.ROD_EVICT_BETWEEN_READS && JSON.parse(env.ROD_EVICT_BETWEEN_READS));
  try {
    return await captured(env, () => withFakeDate(clockMs, () => command(path, args, env, dirname(env.CLAUDE_CONFIG_DIR))));
  } finally { restore(); }
}
