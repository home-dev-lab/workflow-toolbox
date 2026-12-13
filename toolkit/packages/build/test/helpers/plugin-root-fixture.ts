import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const definitions = ['plugin/agents/opencode-envelope.md', 'plugin/launch-agents/agents/opencode-envelope.md']
export const verifierDefinitions = ['plugin/agents/opencode-verifier.md', 'plugin/launch-agents/agents/opencode-verifier.md']
export const root = fileURLToPath(new URL('../../../../..', import.meta.url))
export function expressions(file: string) {
  const source = readFileSync(join(root, file), 'utf8')
  return [...source.matchAll(/node "(\$\{CLAUDE_PLUGIN_ROOT:-[^]*?)\/bin\/wt-opencode-envelope\.mjs"/g)].map(match => match[1]!)
}
export function pluginRootFixture() {
  const directory = mkdtempSync(join(tmpdir(), 'plugin-root-integration-'))
  const config = join(directory, 'home/.claude'), legacy = join(directory, 'legacy/.claude')
  const content = join(directory, 'cache/workflow-toolbox/workflow-toolbox/9.9.9')
  mkdirSync(join(content, 'bin'), { recursive: true })
  writeFileSync(join(content, 'bin/wt-opencode-envelope.mjs'), '// fixture\n')
  writeFileSync(join(content, 'bin/wt-opencode-json-extractor.mjs'), '// fixture\n')
  const registry = { 'workflow-toolbox@workflow-toolbox': [{ scope: 'user', installPath: content, version: '9.9.9' }] }
  for (const [dir, data] of [[config, { version: 2, plugins: registry }], [legacy, registry]] as const) {
    mkdirSync(join(dir, 'plugins'), { recursive: true })
    writeFileSync(join(dir, 'plugins/installed_plugins.json'), JSON.stringify(data))
  }
  return { directory, config, legacy, content, env: () => ({ PATH: dirname(process.execPath), CLAUDE_CONFIG_DIR: config }),
    dispose: () => rmSync(directory, { recursive: true, force: true }) }
}
