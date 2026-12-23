import { setPilotSuiteIntegration } from './pilot-suite-mode.js'

export async function integrationCases(kind: 'runner' | 'lifecycle') {
  setPilotSuiteIntegration(true)
  if (kind === 'runner') await import('../pilot-runner.test.js')
  else await import('../sdk-pilot-lifecycle-server.test.js')
}
