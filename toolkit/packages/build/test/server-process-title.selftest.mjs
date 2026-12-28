// Preserve the standalone entry and the helpers used by the integration suite.
import { isInvokedDirectly } from '../../../../plugin/bin/lib/host/entry-guard.mjs'
import { registerProcessTitleTests } from './server-process-title.integration.test.mjs'
export { LINUX_SKIP_REASON, checkServerProcessTitle, checkShortProcessTitles } from './server-process-title.integration.test.mjs'

if (isInvokedDirectly(import.meta.url)) registerProcessTitleTests((await import('node:test')).test)
