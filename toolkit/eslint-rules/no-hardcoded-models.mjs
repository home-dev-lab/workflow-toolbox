import { resolve } from 'node:path'

const defaultsFile = resolve(import.meta.dirname, '../../plugin/bin/lib/executor-defaults.mjs')
const modelId = /(?<![\w./-])(?:[\w.-]+\/)?(?:gpt-\d[\w.-]*|claude-(?:opus|sonnet|haiku|fable)-[\w.-]+)(?![\w./-])/g

function constantText(node, context, seen) {
  let scope = context.sourceCode.getScope(node)
  while (scope && !scope.set.has(node.name)) scope = scope.upper
  const variable = scope?.set.get(node.name)
  const definition = variable?.defs[0]
  if (definition?.parent?.kind !== 'const' || !definition.node.init || seen.has(variable)) return null
  return staticText(definition.node.init, context, new Set([...seen, variable]))
}

function staticText(node, context, seen = new Set()) {
  if (node.type === 'Identifier') return constantText(node, context, seen)
  if (node.type === 'Literal') return literalText(node.value)
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    const left = staticText(node.left, context, seen), right = staticText(node.right, context, seen)
    return left === null || right === null ? null : left + right
  }
  if (node.type !== 'TemplateLiteral') return null
  return templateText(node, context, seen)
}

function literalText(value) {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : null
}

function templateText(node, context, seen) {
  const values = node.expressions.map(expression => staticText(expression, context, seen))
  if (values.includes(null)) return null
  return node.quasis.map((part, index) => (part.value.cooked ?? part.value.raw) + (values[index] ?? '')).join('')
}

function containsModel(value) {
  if (/^(?:The )?(?:deprecated|historical|retired|previous) model was /i.test(value)) return false
  return typeof value === 'string' && [...value.matchAll(modelId)].some(([id]) => !/\.(?:md|json|txt|mjs|js|ts)$/i.test(id))
}

function regexText(pattern) {
  return pattern.replaceAll('\\.', '.').replace(/\[(?:0-9|\\d)\][+*]?/g, '0')
}

export const noHardcodedModels = {
  meta: {
    type: 'problem', schema: [],
    docs: { description: 'Keep model identifiers in the single defaults module and resolve user settings at call sites.' },
    messages: { model: 'Model identifiers belong in plugin/bin/lib/executor-defaults.mjs; resolve a named model option through plugin-options.mjs here.' },
  },
  create(context) {
    const filename = context.filename.replaceAll('\\', '/')
    if (resolve(context.filename) === defaultsFile || /(?:^|\/)(?:test-support|fixtures)\//.test(filename) || /\.(?:test|selftest)\.[^/]+$/.test(filename)) return {}
    const check = (node, value) => {
      if (containsModel(value)) context.report({ node, messageId: 'model' })
    }
    return {
      Literal: (node) => check(node, node.regex ? regexText(node.regex.pattern) : node.value),
      TemplateElement: (node) => check(node, node.value.cooked ?? node.value.raw),
      BinaryExpression: (node) => check(node, staticText(node, context)),
      TemplateLiteral: (node) => { if (node.expressions.length) check(node, staticText(node, context)) },
    }
  },
}
