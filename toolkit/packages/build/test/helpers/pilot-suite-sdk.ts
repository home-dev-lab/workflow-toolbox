type Handler = (...args: unknown[]) => unknown
type Tool = { name: string; handler: Handler }

// Schemas are only constructed here; transport/schema validation belongs to SDK integration.
class Schema {
  optional() { return this }
  min() { return this }
  int() { return this }
  positive() { return this }
  strict() { return this }
}
const schema = new Schema()
const z = { string: () => schema, number: () => schema, array: () => schema, enum: () => schema, object: () => schema }
export const pilotSuiteSdk = {
  tool: (name: string, _description: string, _schema: unknown, handler: Handler) => ({ name, handler }),
  createSdkMcpServer: ({ name, tools }: { name: string; tools: Tool[] }) => ({
    type: 'sdk', name, instance: { _registeredTools: Object.fromEntries(tools.map(tool => [tool.name, { handler: tool.handler }])) },
  }),
}

export function pilotSuiteRequire() {
  const require = (name: string) => {
    if (name === 'zod') return { z }
    if (name === '@anthropic-ai/claude-agent-sdk') return pilotSuiteSdk
    throw new Error(`unexpected SDK dependency: ${name}`)
  }
  require.resolve = (name: string) => {
    if (name !== '@anthropic-ai/claude-agent-sdk') throw new Error(`unexpected SDK resolution: ${name}`)
    return '/fixture/sdk/index.cjs'
  }
  return require
}
