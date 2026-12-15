const HARNESS_ALIASES = new Set(['haiku', 'sonnet', 'opus', 'fable'])

// Blank selections fall through at every source. Syntax is checked locally; availability is
// owned by the selected provider, and pilot/executor callers retain their family/consent checks.
export function modelSettingValue(value) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new Error(`invalid model value: ${String(value)}`)
  const selected = value.trim()
  if (!selected) return undefined
  if (HARNESS_ALIASES.has(selected) || /^[\w.-]+\/[\w.-]+$/.test(selected)
    || /^(?:gpt-\d[\w.-]*|claude-[\w.-]+)$/.test(selected)) return selected
  throw new Error(`invalid model value: ${value}; set a harness alias, full model id or provider/model`)
}

export function resolveModelSetting({ explicit, plugin, env = {}, key, settingsEnv = {}, fallback, legacyKey }) {
  const sources = [
    [explicit, 'explicit'], [plugin?.present ? plugin.value : undefined, 'plugin option'],
    [env[key], 'env'], [legacyKey ? env[legacyKey] : undefined, 'env'],
    [settingsEnv[key], 'settings'], [legacyKey ? settingsEnv[legacyKey] : undefined, 'settings'],
  ]
  for (const [candidate, source] of sources) {
    const value = modelSettingValue(candidate)
    if (value !== undefined) return { value, source }
  }
  return { value: fallback, source: 'default' }
}
