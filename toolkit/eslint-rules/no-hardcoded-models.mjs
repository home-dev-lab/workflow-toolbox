import { resolve } from 'node:path'

const defaultsFile = resolve(import.meta.dirname, '../../plugin/bin/lib/executor-defaults.mjs')
const modelId = /\b(?:[\w.-]+\/)?(?:gpt-\d[\w.-]*|claude-(?:opus|sonnet|haiku|fable)-\d[\w.-]*)\b/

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
      if (typeof value === 'string' && modelId.test(value)) context.report({ node, messageId: 'model' })
    }
    return {
      Literal: (node) => check(node, node.value),
      TemplateElement: (node) => check(node, node.value.cooked ?? node.value.raw),
    }
  },
}
