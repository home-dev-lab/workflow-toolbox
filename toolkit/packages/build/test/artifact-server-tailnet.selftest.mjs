// Keep the standalone entry for cases sealed against real clocks, processes, and sockets.
import { registerTailnetTests } from './artifact-server-tailnet.integration.test.mjs'
registerTailnetTests(false)
