import { readFileSync } from 'node:fs'

// Execute the actual entry-point body with explicit module/process doubles.
// Imports are supplied by the caller; no child, admission wait or SDK lookup runs.
export async function scriptBoundary(file, bindings, result = '') {
  const source = readFileSync(file, 'utf8').replace(/^#!.*\n/, '')
    .replace(/^import .* from .*\n/gm, '')
    .replace(/^export /gm, '')
    .replace('main().then((code)', 'await main().then((code)')
    .replaceAll('await import(', 'await dynamicImport(')
    .replaceAll('import.meta.url', JSON.stringify(file.href))
  const evaluate = new (Object.getPrototypeOf(async function () {}).constructor)(...Object.keys(bindings), source + `\n${result}`)
  return await evaluate(...Object.values(bindings))
}

export function pilotCliBindings(process, runPilot, sdk) {
  return {
    process, existsSync: () => true, pathToFileURL: (value) => new URL(value),
    parsePilotRunnerArgs: () => ({ dir: '/fixture', contract: '/contract', cardFile: '/card' }),
    runPilot, resolvePilotModels: () => ({}), recordSessionEnvLog: () => {},
    resolveWorkflowToolboxOption: () => ({ value: 1 }),
    pilotAdmission: { awaitPilotAdmission: async () => ({}), finishPilotAdmission: async () => {} },
    resolveAgentSdk: () => ({ entryPath: sdk }), resolvedAgentSdkCodePaths: () => [], dynamicImport: async () => ({}),
    decidePilotRun: () => {}, setTimeout: () => ({ unref() {} }),
  }
}
