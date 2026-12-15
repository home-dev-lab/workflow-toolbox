// Integration: process death, concurrent writers and compaction crashes require real OS ownership.
import { integrationCases } from './helpers/launcher-cases.mjs'
await integrationCases()
await import('./launcher-journal.node.test.mjs')
