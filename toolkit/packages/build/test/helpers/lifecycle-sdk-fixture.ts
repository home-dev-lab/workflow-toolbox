// The lifecycle tests exercise registered handlers; SDK transport remains a separate contract.
type Tool = { name: string; handler: (args: Record<string, unknown>) => unknown }
export const lifecycleSdkFixture = {
  tool: (name: string, _description: string, _schema: unknown, handler: Tool['handler']) => ({ name, handler }),
  createSdkMcpServer: ({ tools }: { tools: Tool[] }) => ({
    instance: { _registeredTools: Object.fromEntries(tools.map(tool => [tool.name, { handler: tool.handler }])) },
  }),
}
