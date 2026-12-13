// Integration: real publisher/reader races and SIGKILL verify exclusive publication and dead-owner recovery.
import { integrationCases } from './helpers/launcher-cases.mjs'
await integrationCases()
await import('./launcher-maildir.node.test.mjs')
