const HARNESS_ALIASES = new Set(['haiku', 'sonnet', 'opus', 'fable'])

// Blank selections fall through at every source. Syntax is checked locally; availability is
// owned by the selected provider, and pilot/executor callers retain their family/consent checks.
export function modelSettingValue(value, setting) {
  if (value === undefined || value === null) return undefined
  const invalid = `invalid model value${setting ? ` for ${setting}` : ''}: ${typeof value} ${String(value)}`
  if (typeof value !== 'string') throw new Error(invalid)
  const selected = value.trim()
  if (!selected) return undefined
  if (HARNESS_ALIASES.has(selected) || /^[\w.-]+\/[\w.-]+$/.test(selected)
    || /^(?:gpt-\d[\w.-]*|claude-[\w.-]+)$/.test(selected)) return selected
  throw new Error(`${invalid}; set a harness alias, full model id or provider/model`)
}

export function resolveModelSetting({ explicit, plugin, env = {}, key, settingsEnv = {}, fallback, legacyKey }) {
  const sources = [
    [explicit, 'explicit', key], [legacyKey ? env[legacyKey] : undefined, 'env', legacyKey],
    [plugin?.present ? plugin.value : undefined, 'plugin option', key?.replace(/^WT_/, '').toLowerCase()],
    [env[key], 'env', key], [settingsEnv[key], 'settings', key],
    [legacyKey ? settingsEnv[legacyKey] : undefined, 'settings', legacyKey],
  ]
  for (const [candidate, source, name] of sources) {
    const value = modelSettingValue(candidate, `${source} ${name}`)
    if (value !== undefined) return { value, source }
  }
  return { value: fallback, source: 'default' }
}
