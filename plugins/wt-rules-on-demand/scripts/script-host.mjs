import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Register an explicit host for one script evaluation, including query-qualified URLs.
// Ordinary command entries use the real process, environment, clock and child launcher.
const registered = new Map();
const processHost = Object.freeze({
  argv: () => process.argv,
  cwd: () => process.cwd(),
  env: () => process.env,
  log: (...args) => console.log(...args),
  error: (...args) => console.error(...args),
  exit: (code) => process.exit(code),
  setExitCode: (code) => { process.exitCode = code; },
  now: () => new Date(),
  stdin: () => process.stdin,
  write: (text) => process.stdout.write(text),
  execPath: () => process.execPath,
  spawn: (...args) => spawn(...args),
  platform: () => process.platform,
  kill: (pid, signal) => process.kill(pid, signal),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
});

// Node imports a linked file under its physical URL, so both sides are compared by real path plus query.
function hostKey(moduleUrl) {
  const text = String(moduleUrl);
  if (!text.startsWith('file:')) return text;
  const key = pathToFileURL(realpathSync(fileURLToPath(text)));
  key.search = new URL(text).search;
  return key.href;
}

// The same evaluation (query) or the same file name: the registered module under another path.
function sameModule(left, right) {
  if (!left.startsWith('file:') || !right.startsWith('file:')) return false;
  const a = new URL(left), b = new URL(right);
  return basename(a.pathname) === basename(b.pathname) || (a.search !== '' && a.search === b.search);
}

// Returns the removal of this registration, for an evaluation that ends before it asks for its host.
export function registerScriptHost(moduleUrl, host) {
  const key = hostKey(moduleUrl);
  registered.set(key, { ...processHost, ...host });
  return () => { registered.delete(key); };
}

export function scriptHost(moduleUrl) {
  if (!registered.size) return processHost;
  const key = hostKey(moduleUrl);
  const host = registered.get(key);
  registered.delete(key);
  if (host) return host;
  const pending = [...registered.keys()].find((other) => sameModule(other, key));
  if (pending) throw new Error(`script host registered for ${pending}, but the module asks as ${key}`);
  return processHost;
}
