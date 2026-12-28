// Keep the original standalone entry for dependency-free scanner and validation cases.
import { registerBoundedTests } from './bounded-hook-spawn.integration.test.mjs'
registerBoundedTests(false)
