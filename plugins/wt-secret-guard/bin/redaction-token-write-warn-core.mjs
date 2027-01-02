// The wrapper owns stdin and fail-open handling; this function formats one parsed input.
const shippedScan = () => import('./redaction-token-scan.mjs')

export async function warningLine(input, loadScan = shippedScan, options = {}) {
  if (input?.hook_event_name !== 'PreToolUse') return ''
  const { scanHookInput, warningContext } = await loadScan()
  const result = scanHookInput(input, options)
  if (result.exempt || !result.total) return ''
  const additionalContext = warningContext(input.tool_name, result)
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext } }) + '\n'
}
