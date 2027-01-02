import { format } from 'node:util';
import { runRules } from '../scripts/rules-command.mjs';
import { compareHealth, policyOutcome } from './health-matrix.mjs';

class Exited extends Error {}

// Runs the rules CLI body in process against an injected host and returns the spawnSync-shaped
// { status, stdout, stderr }. Every `migrate --user` row first proves that health presence leaves the
// static profile outcome unchanged (the matrix the spawned CLI fixtures used to run under a preload).
export function testHost({ env, cwd, policy = {} }) {
  const out = { status: 0, stdout: '', stderr: '', exited: false };
  const line = (key) => (...args) => { if (!out.exited) out[key] += `${format(...args)}\n`; };
  const host = {
    env, cwd: () => cwd,
    log: line('stdout'), error: line('stderr'),
    write: (text) => { if (!out.exited) out.stdout += text; },
    fail: (code) => { if (!out.exited) out.status = code; },
    exit: (code) => { out.status = code; out.exited = true; throw new Exited(`exit ${code}`); },
    policy: { ...policy, warn: line('stderr') },
  };
  return { host, out };
}

export async function runRulesCli(argv, options) {
  const { host, out } = testHost(options);
  if (argv[0] === 'migrate' && argv.includes('--user')) await compareHealth(argv, policyOutcome(options.env, options.policy));
  try { await runRules(argv, host); }
  catch (error) { out.status = 1; out.stderr += `${error.stack}\n`; }
  return { status: out.status, stdout: out.stdout, stderr: out.stderr };
}
