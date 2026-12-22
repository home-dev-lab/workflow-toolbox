import { spawn } from 'node:child_process';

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

export function registerScriptHost(moduleUrl, host) {
  registered.set(String(moduleUrl), { ...processHost, ...host });
}

export function scriptHost(moduleUrl) {
  const host = registered.get(String(moduleUrl));
  registered.delete(String(moduleUrl));
  return host ?? processHost;
}
