#!/usr/bin/env node
// Per-rule compliance report over the wt-rules-on-demand plugin store.
//
// `served` comes from the store's `served` counters, which the hook bumps on every injection whatever the
// rule declares — never from verdict rows: a rule whose compliance is `none` writes no verdict row, and
// counting served from verdicts alone reported zero deliveries.
// `check` says whether the rule file declares a checkable compliance ("declared") or not ("no check
// declared": compliance `none`, no compliance block, or no rule file found). A declared
// rule that was served yet has no verdict row is flagged in `note`, never left silent.
//
//   node compliance-report.mjs [--store <file> [--store-archives <dir>]] [--project <dir>] [--config-dir <dir>] [--json]
// Store-key archives (what the hook moved out of an over-budget store) come from the config dir's quality data on the
// default store, and for a named --store only from --store-archives: a snapshot is never mixed with another store's.
// Default rules dirs: <cwd>/.claude/rules-on-demand and <config dir>/rules-on-demand.
import { complianceReport } from './compliance-report-lib.mjs';

await complianceReport({ args: process.argv.slice(2), env: process.env, cwd: process.cwd(), log: console.log, error: console.error, exit: (code) => process.exit(code) });
