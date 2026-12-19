#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { runDeepCli } from '../src/deep/cli.js';
import { createHandleStore } from '../src/deep/handle.js';

const scriptPath = fileURLToPath(import.meta.url);
const store = createHandleStore();

const exitCode = await runDeepCli(process.argv.slice(2), {
  env: process.env,
  store,
  spawn,
  fetch: globalThis.fetch,
  now: Date.now,
  cwd: () => process.cwd(),
  execPath: process.execPath,
  scriptPath,
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
});
if (exitCode !== undefined) process.exitCode = exitCode;
