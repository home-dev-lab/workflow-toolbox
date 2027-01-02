import { resolveWorkflowToolboxOption } from './plugin-options.mjs'

export function chatTool(action, env = process.env) {
  return chatTools(action, env)[0] || ''
}

const warned = new Set()
export function chatTools(action, env = process.env) {
  const value = resolveWorkflowToolboxOption('chat_tool_prefix', { env }).value
  const prefixes = value.split(',').map((part) => part.trim()).filter(Boolean)
  if (prefixes.some((prefix) => !/^mcp__(?:(?!__)[\w-])+__$/.test(prefix)) && !warned.has(value)) {
    warned.add(value)
    process.stderr.write('chat_tool_prefix: expected comma-separated mcp__server__ prefixes (including the final __).\n')
  }
  return [...new Set(prefixes.filter((prefix) => /^mcp__(?:(?!__)[\w-])+__$/.test(prefix)))].map((prefix) => `${prefix}${action}`)
}

export function authorizationToolHint(env = process.env) {
  const tool = chatTool('request_authorization', env)
  return tool ? `Call ${tool}` : 'Use the signed authorization channel provided by the session'
}
