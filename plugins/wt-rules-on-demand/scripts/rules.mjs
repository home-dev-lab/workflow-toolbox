#!/usr/bin/env node
import { processHost, runRules } from './rules-command.mjs';

await runRules(process.argv.slice(2), processHost());
