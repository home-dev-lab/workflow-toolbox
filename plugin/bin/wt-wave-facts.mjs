#!/usr/bin/env node
import { isInvokedDirectly } from './lib/host/entry-guard.mjs'
import { runCli } from './lib/wave-facts.mjs'

if (isInvokedDirectly(import.meta.url)) process.exitCode = await runCli(process.argv.slice(2))
