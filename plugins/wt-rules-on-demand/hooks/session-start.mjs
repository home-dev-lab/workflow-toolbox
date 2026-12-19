#!/usr/bin/env node
// SessionStart command entry: the work lives in session-start-run.mjs; this file hands it the real process.
import { spawn } from 'node:child_process';
import { EXIT, sessionStart } from './session-start-run.mjs';

let input = '';
for await (const chunk of process.stdin) input += chunk;
const event = JSON.parse(input || '{}');
const io = { env: process.env, write: (text) => process.stdout.write(text), cwd: () => process.cwd(), now: Date.now, spawn };
if (await sessionStart(event, io) === EXIT) process.exit(0);
