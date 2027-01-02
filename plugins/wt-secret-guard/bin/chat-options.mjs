import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { chatPrefixes } from '../hooks/config.js'

export function configuredChatPrefix(env = process.env) {
  try {
    const root = env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), '.claude')
    const settings = JSON.parse(readFileSync(join(root, 'settings.json'), 'utf8'))
    const values = Object.entries(settings.pluginConfigs || {})
      .filter(([name]) => name.startsWith('wt-secret-guard@') && settings.enabledPlugins?.[name] === true)
      .map(([, entry]) => entry?.options?.chatToolPrefix)
      .filter((value) => typeof value === 'string')
    if (!values.length || values.some((value) => value !== values[0])) return ''
    return chatPrefixes(values[0]).join(',')
  } catch { return '' }
}
