// Integration: SIGKILL during a journal append bypasses cleanup and tests real process-death recovery.
import { integrationCases } from './helpers/launcher-cases.mjs'
await integrationCases()
await import('./launcher-journal-append.node.test.mjs')
