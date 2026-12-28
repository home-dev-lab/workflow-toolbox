// Preserve the standalone entry and the registration API used by the integration suite.
import { isInvokedDirectly } from '../../../../plugin/bin/lib/host/entry-guard.mjs'
import { registerArtifactCspTests } from './artifact-server-csp.integration.test.mjs'
export { registerArtifactCspTests }

if (isInvokedDirectly(import.meta.url)) registerArtifactCspTests(await import('node:test'))
