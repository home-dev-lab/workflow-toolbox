import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

// Evaluate named committed function declarations with explicit imports, without invoking a CLI.
// Tests assert behavior; this adapter only replaces the module-linking boundary.
export function sourceFunctions(url, names, imports, supplied) {
  const original = supplied ?? readFileSync(String(url).startsWith('file:') ? new URL(url) : url, 'utf8')
  const selected = names.map((name) => {
    const declaration = new RegExp(`^(?:export )?(?:async )?function ${name}\\([^]*?^}`, 'm').exec(original)
    if (!declaration) throw new Error(`function unavailable: ${name}`)
    return declaration[0]
  }).join('\n')
  const source = selected
    .replace(/^export (?=(?:async )?(?:function|const|class))/gm, '')
    .replaceAll('import.meta.url', JSON.stringify(String(url)))
  return runInNewContext(`${source}\n;({${names.join(',')}})`, { URL, Buffer, ...imports })
}
