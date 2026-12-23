#!/usr/bin/env node
// Quality watchdog entry: the loop lives in quality-watchdog-run.mjs; this file hands it the real process and clock.
import { watchQuality } from './quality-watchdog-run.mjs';
import { scriptHost } from './script-host.mjs';

const host = scriptHost(import.meta.url);
const [pidText, latest, startText] = host.argv().slice(2);
const pid = Number(pidText);
const started = Number(startText) || host.now().getTime();
const now = () => host.now().getTime();
const processApi = { platform: host.platform(), kill: (pid, signal) => host.kill(pid, signal) };
if (await watchQuality({ pid, latest, started, now, sleep: host.sleep, processApi }) === 'exited') host.exit(0);
