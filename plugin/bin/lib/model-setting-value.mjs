import { HARNESS_MODEL_ALIASES } from './executor-defaults.mjs'

// Blank selections fall through at every source. Syntax is checked locally; availability is
// owned by the selected provider, and pilot/executor callers retain their family/consent checks.
export function modelSettingValue(value, setting) {
  if (value === undefined || value === null) return undefined
  const invalid = `invalid model value${setting ? ` for ${setting}` : ''}: ${typeof value} ${String(value)}`
  if (typeof value !== 'string') throw new Error(invalid)
  const selected = value.trim()
  if (!selected) return undefined
  if (HARNESS_MODEL_ALIASES.includes(selected) || /^[\w.-]+\/[\w.-]+$/.test(selected)
    || /^(?:gpt-\d[\w.-]*|claude-[\w.-]+)$/.test(selected)) return selected
  throw new Error(`${invalid}; set a harness alias, full model id or provider/model`)
}

// An explicit choice (CLI flag, a task's own model) reaches the provider as given: only its type is
// checked, since the provider owns which names exist and bare names stay runnable.
export function explicitModelValue(value, setting) {
  if (value === undefined || value === null) return undefined
  const invalid = `invalid model value${setting ? ` for ${setting}` : ''}`
  if (typeof value !== 'string') throw new Error(`${invalid}: ${typeof value} ${String(value)}`)
  const trimmed = value.trim()
  // eslint-disable-next-line no-control-regex -- the point is to refuse control characters inside a model name.
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) throw new Error(`${invalid}: control character in ${JSON.stringify(value)}`)
  return trimmed || undefined
}

export function resolveModelSetting({ explicit, plugin, env = {}, key, settingsEnv = {}, fallback, legacyKey }) {
  const setting = modelSettingValue
  const sources = [
    [explicit, 'explicit', key, explicitModelValue], [legacyKey ? env[legacyKey] : undefined, 'env', legacyKey, setting],
    [plugin?.present ? plugin.value : undefined, 'plugin option', key?.replace(/^WT_/, '').toLowerCase(), setting],
    [env[key], 'env', key, setting], [settingsEnv[key], 'settings', key, setting],
    [legacyKey ? settingsEnv[legacyKey] : undefined, 'settings', legacyKey, setting],
  ]
  for (const [candidate, source, name, read] of sources) {
    const value = read(candidate, `${source} ${name}`)
    if (value !== undefined) return { value, source }
  }
  return { value: fallback, source: 'default' }
}
