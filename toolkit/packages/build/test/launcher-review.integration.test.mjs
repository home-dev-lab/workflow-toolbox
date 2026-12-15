// Integration: concurrent same-key publishers and SIGKILL exercise atomic reservation and retention durability.
import { integrationCases } from './helpers/launcher-cases.mjs'
await integrationCases()
await import('./launcher-review.node.test.mjs')
