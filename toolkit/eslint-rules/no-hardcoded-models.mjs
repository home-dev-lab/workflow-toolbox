import { resolve } from 'node:path'

const defaultsFile = resolve(import.meta.dirname, '../../plugin/bin/lib/executor-defaults.mjs')
const modelId = /(?<![\w./-])(?:[\w.-]+\/)?(?:gpt-\d[\w.-]*|claude-(?:opus|sonnet|haiku|fable)-\d[\w.-]*)(?![\w./-])/g

function staticText(node) {
  if (node.type === 'Literal') return typeof node.value === 'string' || typeof node.value === 'number' ? String(node.value) : null
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    const left = staticText(node.left), right = staticText(node.right)
    return left === null || right === null ? null : left + right
  }
  if (node.type !== 'TemplateLiteral') return null
  const values = node.expressions.map(staticText)
  if (values.includes(null)) return null
  return node.quasis.map((part, index) => (part.value.cooked ?? part.value.raw) + (values[index] ?? '')).join('')
}

function containsModel(value) {
  return typeof value === 'string' && [...value.matchAll(modelId)].some(([id]) => !/\.(?:md|json|txt|mjs|js|ts)$/i.test(id))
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
      Literal: (node) => check(node, node.regex ? node.regex.pattern.replaceAll('\\.', '.') : node.value),
      TemplateElement: (node) => check(node, node.value.cooked ?? node.value.raw),
      BinaryExpression: (node) => check(node, staticText(node)),
      TemplateLiteral: (node) => { if (node.expressions.length) check(node, staticText(node)) },
    }
  },
}
