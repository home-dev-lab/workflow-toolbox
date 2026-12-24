import { spawnSync } from 'node:child_process';
import { scriptHost } from './script-host.mjs';

// Nothing registers a host under this name, so the answer is always the real process host.
const processHost = scriptHost('process:host');

// The synchronous child launcher of a command's host. Only the real process host gets the real one:
// an injected host that provides none refuses, so a test can never start a process by omission.
export function hostSpawnSync(host) {
  if (host === processHost) return spawnSync;
  return host.spawnSync ?? (() => { throw new Error('this script host provides no spawnSync'); });
}
