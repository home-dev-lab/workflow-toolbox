import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { transpileModule, ModuleKind, ScriptTarget } from 'typescript'

/** Execute an entire entry with explicit imports/globals; its activation and argv stay intact. */
export async function isolatedModule(url: URL, imports: Record<string, unknown>, globals: Record<string, unknown>) {
  const source = readFileSync(url, 'utf8').replace(/^#![^\n]*\n/, '')
    .replaceAll('import.meta.url', JSON.stringify(url.href))
  const { outputText } = transpileModule(source, {
    compilerOptions: { module: ModuleKind.CommonJS, target: ScriptTarget.ES2022 },
  })
  const exports = {}
  const require = (name: string) => {
    if (!(name in imports)) throw new Error(`unexpected import: ${name}`)
    return imports[name]
  }
  await runInNewContext(`(async () => { ${outputText}\n })()`, { ...globals, exports, require })
  return exports
}
