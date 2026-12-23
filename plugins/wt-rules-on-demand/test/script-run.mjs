import { format } from 'node:util';
import { fileURLToPath } from 'node:url';
import { registerScriptHost } from '../scripts/script-host.mjs';

// Evaluate any plugin command with explicit argv, environment and clock, capturing its output.
let runs = 0;
export class ScriptExit extends Error {
  constructor(code) { super(`script exited ${code}`); this.exitStatus = code; }
}

// Real process operations are never a default: a test provides the ones its command may use.
const refused = (name) => () => { throw new Error(`script-run: this test does not provide ${name}`); };

export async function runScript(moduleUrl, args, { cwd, env, now, host = {} }) {
  const url = new URL(moduleUrl), out = [], err = [];
  url.searchParams.set('script-run', String(++runs));
  let status = 0;
  const unregister = registerScriptHost(url, {
    spawn: refused('spawn'), spawnSync: refused('spawnSync'), kill: refused('kill'), sleep: refused('sleep'),
    argv: () => [process.execPath, fileURLToPath(moduleUrl), ...args], cwd: () => cwd, env: () => env, now,
    log: (...parts) => out.push(format(...parts) + '\n'), error: (...parts) => err.push(format(...parts) + '\n'),
    write: (text) => { out.push(String(text)); },
    exit: (code) => { throw new ScriptExit(code); }, setExitCode: (code) => { status = code; },
    ...host,
  });
  try { await import(url.href); } catch (error) {
    if (!(error instanceof ScriptExit)) throw error;
    status = error.exitStatus ?? 0;
  } finally { unregister(); }
  return { status, stdout: out.join(''), stderr: err.join('') };
}
