#!/usr/bin/env node
// SubagentStart: places the rules a project lists for this agent type (WT_ROD_PRESERVE_RULES) in the sub-agent's first
// context, in the engine's served form, so its first matching act is not refused. It runs at every spawn: the cheap
// checks come before the resolution modules load. It never fails a spawn: any error prints nothing on stdout.
// The work lives in subagent-start-run.mjs; this file hands it the real process.
import { subagentStart } from './subagent-start-run.mjs';

async function readInput() {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  return JSON.parse(input || '{}');
}

async function main() {
  await subagentStart({ readInput, env: process.env, cwd: () => process.cwd(),
    stdout: (text) => process.stdout.write(text), stderr: (text) => process.stderr.write(text) });
  process.exitCode = 0;
}

await main();
