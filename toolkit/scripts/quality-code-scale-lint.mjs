import { enclosingIdentity } from './quality-changed-functions.mjs'
import { COGNITIVE_RULE, reasonsAbove } from './quality-code-scale.mjs'

// These two recommended rules mistake custom assertions and intentional PATH lookups for defects.
const LEFT_OUT = new Set(['sonarjs/no-incomplete-assertions', 'sonarjs/no-os-command-from-path'])
export async function scaleConfig(mode) {
  if (mode === 'off') return {}
  const { default: plugin } = await import('eslint-plugin-sonarjs').catch((error) => {
    throw new Error(`not judged: cannot load eslint-plugin-sonarjs: ${error.message}`)
  })
  const recommended = plugin.configs.recommended.rules
  const rules = Object.fromEntries(Object.entries(recommended)
    .filter(([rule, setting]) => setting !== 'off' && setting !== 0 && !LEFT_OUT.has(rule))
    .map(([rule, setting]) => [rule, Array.isArray(setting) ? ['error', ...setting.slice(1)] : 'error']))
  return { plugins: { sonarjs: plugin }, rules: { ...rules, 'no-await-in-loop': 'error',
    complexity: mode === 'enforce' ? 'off' : ['error', 10], [COGNITIVE_RULE]: ['error', 0] } }
}
export function scaleShape(results, measured, text) {
  const lines = text.split(/\r\n|[\r\n\u2028\u2029]/)
  const functions = measured.functions.map((fn) => ({ ...fn, value: 0, reasons: reasonsAbove(lines, fn.start.line) }))
  const findings = []
  for (const result of results) for (const message of result.messages) {
    const owner = enclosingIdentity(result.messages, message)
    const id = JSON.stringify([owner.key, owner.ordinal])
    if (message.ruleId === COGNITIVE_RULE) setValue(functions, id, message)
    else if (isFinding(message.ruleId)) {
      findings.push({ rule: message.ruleId, line: message.line, message: message.message, owner: id,
        value: Number(/too many lines \((\d+)\)/.exec(message.message)?.[1]), reasons: reasonsAbove(lines, message.line) })
    }
  }
  return { functions, findings }
}
const isFinding = (rule) => rule === 'no-await-in-loop' || rule?.startsWith('sonarjs/') || rule === 'max-lines-per-function'
function setValue(functions, id, message) {
  const fn = functions.find((entry) => entry.id === id)
  const value = Number(/Cognitive Complexity from (\d+) to/.exec(message.message)?.[1])
  if (!fn || !value) throw new Error(`not judged: cannot measure ${message.message}`)
  fn.value = value
}
