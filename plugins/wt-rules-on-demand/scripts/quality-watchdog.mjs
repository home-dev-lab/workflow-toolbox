#!/usr/bin/env node
// Quality watchdog entry: the loop lives in quality-watchdog-run.mjs; this file hands it the real process and clock.
import { watchQuality } from './quality-watchdog-run.mjs';

const [pidText, latest, startText] = process.argv.slice(2);
const pid = Number(pidText);
const started = Number(startText) || Date.now();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
if (await watchQuality({ pid, latest, started, now: Date.now, sleep, processApi: process }) === 'exited') process.exit(0);
