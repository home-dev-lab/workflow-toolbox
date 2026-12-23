#!/usr/bin/env node
// SessionStart command entry: the work lives in session-start-run.mjs; this file hands it the real process.
import { scriptHost } from '../scripts/script-host.mjs';
import { EXIT, sessionStart } from './session-start-run.mjs';

const host = scriptHost(import.meta.url);
let input = '';
for await (const chunk of host.stdin()) input += chunk;
const event = JSON.parse(input || '{}');
const io = { env: host.env(), write: (text) => host.write(text), cwd: () => host.cwd(), now: () => host.now().getTime(), spawn: host.spawn };
if (await sessionStart(event, io) === EXIT) host.exit(0);
