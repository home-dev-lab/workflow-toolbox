import { resolveWorkflowToolboxOption } from './plugin-options.mjs'

export function chatTool(action, env = process.env) {
  const prefix = resolveWorkflowToolboxOption('chat_tool_prefix', { env }).value.trim()
  return /^mcp__[\w-]+__$/.test(prefix) ? `${prefix}${action}` : ''
}

export function authorizationToolHint(env = process.env) {
  const tool = chatTool('request_authorization', env)
  return tool ? `Call ${tool}` : 'Use the signed authorization channel provided by the session'
}
