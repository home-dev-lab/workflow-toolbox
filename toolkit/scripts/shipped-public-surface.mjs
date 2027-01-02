import { readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'

// Every compatibility exception is limited to an exact source line or a legal field.
export const PUBLIC_SURFACE_EXCEPTIONS = [
  { file: /(?:^|\/)CHANGELOG\.md$/, word: /./, reason: 'Published release history is immutable.' },
  { file: /(?:^|\/)(?:LICENSE|COMMERCIAL-LICENSE\.md)$/, word: /./, reason: 'Legal attribution is retained.' },
  { file: /(?:^|\/)\.claude-plugin\/plugin\.json$/, line: /"name":/, word: /./, reason: 'Manifest author attribution is retained.', authorOnly: true },
  { file: /^plugin\/bin\/lib\/signature-attestation\.mjs$/, line: /JSON\.stringify\(\['atrium:native-ask-signature:v1'/, word: /^atrium$/i, reason: 'Signed legacy wire domain must remain byte-identical for existing pins.' },
  { file: /^plugin\/bin\/lib\/rule-narrative-split\.mjs$/, line: /'ATRIUM_IDENTITY'/, word: /^atrium$/i, reason: 'Remove the legacy identity variable from child environments.' },
  { file: /^plugin\/bin\/lib\/host\/suite-lock-offload-process\.mjs$/, line: /tmpdir\(\), 'wt-suite-offload-'/, word: /^wt-suite$/i, reason: 'Existing private temporary-directory prefix belongs to the public suite-lock program.' },
  { file: /^plugin\/bin\/lib\/sdk-role-profile\.mjs$/, line: /(?:CONTEXT_PREFIX =|mcpServers:|const cacheDir =|const entries =)/, word: /^context-mode$/i, reason: 'Exact MCP namespace and installed-plugin registry keys are compatibility identifiers.' },
  { file: /./, word: /^wt-suite$/i, line: /wt-suite-lock/, reason: 'The public suite-lock executable and its state directory retain their names.', lockOnly: true },
]

function* files(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const file = join(directory, entry.name)
    if (entry.isDirectory()) yield* files(file)
    else if (entry.isFile()) yield file
  }
}

function wordsAt(root) {
  const manifest = JSON.parse(readFileSync(join(root, 'plugin/.claude-plugin/plugin.json'), 'utf8'))
  const first = manifest.author.name.split(/\s+/)[0]
  const escaped = first.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`atrium|context-mode|wt-suite|${escaped}`, 'gi')
}

function exempt(entry, file, line, word) {
  if (!entry.file.test(file) || !entry.word.test(word)) return false
  if (entry.authorOnly) return false // The exact author field was removed structurally before scanning.
  if (entry.lockOnly) return !line.replaceAll(/wt-suite-lock[\w.-]*/g, '').match(/wt-suite/i)
  return !entry.line || entry.line.test(line)
}

function scanFile(root, file, words, exceptions, used, owner) {
  const name = relative(root, file).replaceAll('\\', '/')
  if (/\.(?:test|selftest)\./.test(name)) return [`${name}:1: forbidden test file`]
  const hits = []
  for (const [index, line] of publicText(root, file, exceptions, used, owner).split(/\r?\n/).entries()) {
    const normalized = line.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    for (const [word] of normalized.matchAll(words)) {
      const allowed = exceptions.find((entry) => exempt(entry, name, line, word))
      if (allowed) used.add(allowed)
      else hits.push(`${name}:${index + 1}: forbidden ${word}`)
    }
  }
  return hits
}

function publicText(root, file, exceptions, used, owner) {
  const text = readFileSync(file, 'utf8')
  const name = relative(root, file).replaceAll('\\', '/')
  const exception = exceptions.find((entry) => entry.authorOnly && entry.file.test(name))
  if (!exception) return text
  const manifest = JSON.parse(text)
  if (manifest.author?.name === owner) {
    manifest.author.name = ''
    used.add(exception)
  }
  return JSON.stringify(manifest, null, 2)
}

export function auditPublicSurface(root, exceptions = PUBLIC_SURFACE_EXCEPTIONS) {
  const marketplace = JSON.parse(readFileSync(join(root, '.claude-plugin/marketplace.json'), 'utf8'))
  const owner = JSON.parse(readFileSync(join(root, 'plugin/.claude-plugin/plugin.json'), 'utf8')).author.name
  const used = new Set()
  const words = wordsAt(root)
  const hits = marketplace.plugins.flatMap(({ source }) => [...files(join(root, source))]
    .flatMap((file) => scanFile(root, file, words, exceptions, used, owner)))
  for (const entry of exceptions) {
    if (!entry.reason || !used.has(entry)) hits.push(`exceptions:1: unused exception (${entry.reason || 'missing reason'})`)
  }
  return hits
}
