import fs from 'node:fs'

process.stdout.on('error', () => {})
process.on('uncaughtException', () => process.exit(0))
process.on('unhandledRejection', () => process.exit(0))

async function main() {
  try {
    const input = JSON.parse(fs.readFileSync(0, 'utf8'))
    if (input?.hook_event_name !== 'PreToolUse') return
    const { warningLine } = await import('./redaction-token-write-warn-core.mjs')
    const { configuredChatPrefix } = await import('./chat-options.mjs')
    const line = await warningLine(input, undefined, { chatToolPrefix: configuredChatPrefix() })
    if (line) process.stdout.write(line)
  } catch { /* Best-effort warning, including unavailable dependencies. */ }
}

await main()
