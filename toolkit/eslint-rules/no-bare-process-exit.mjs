import { relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import baseline from './process-exit-baseline.json' with { type: 'json' }

const root = fileURLToPath(new URL('../../', import.meta.url))

function isExit(node) {
  if (node.type !== 'MemberExpression' || node.object.name !== 'process') return false
  return node.computed ? node.property.value === 'exit' : node.property.name === 'exit'
}

export const noBareProcessExit = {
  meta: {
    type: 'problem',
    schema: [],
    messages: { bare: 'Return after setting process.exitCode, releasing owned handles first; an unavoidable exit needs an adjacent process-exit-allow: <reason> comment.' },
  },
  create(context) {
    const file = relative(root, context.filename).replaceAll('\\', '/')
    let count = 0
    return {
      CallExpression(node) {
        if (!isExit(node.callee)) return
        const comments = context.sourceCode.getCommentsBefore(node.parent)
        const allowed = comments.some((comment) => comment.loc.end.line >= node.loc.start.line - 1
          && /process-exit-allow:\s*\S.+/.test(comment.value))
        if (allowed) return
        count++
        if (count > (baseline[file] || 0)) context.report({ node, messageId: 'bare' })
      },
    }
  },
}
