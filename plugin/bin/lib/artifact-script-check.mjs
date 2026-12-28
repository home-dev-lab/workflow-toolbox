// Link-time usability check, not an HTML sanitizer. Policy remains the server's decision.
const INLINE_REFUSAL = 'This page’s scripts are blocked by its served policy; the reader may see empty content or dead buttons.\nAdd this exact first line: <!-- wt-artifact-server: rich -->'
const EXTERNAL_REFUSAL = 'This page’s scripts will not load: every mode blocks scripts with an absolute address, so the reader may see empty content or dead buttons.\nPut the script in the page.'
const LOCAL_REFUSAL = 'This page’s script files are blocked by its served policy; the reader may see empty content or dead buttons.\nFor trusted same-origin scripts, add this exact first line: <!-- wt-artifact-server: interactive -->'
const JAVASCRIPT_TYPES = /^(?:(?:text|application)\/(?:x-)?(?:java|ecma)script(?:1\.[0-5])?|text\/(?:jscript|livescript))$/i

function attributes(tag) {
  const result = new Map()
  const pattern = /([^\s/=>]+)\s*(=?)/g
  for (let match = pattern.exec(tag); match; match = pattern.exec(tag)) {
    const name = match[1].toLowerCase()
    const value = attributeValue(match[2] ? tag.slice(pattern.lastIndex).trimStart() : '')
    if (match[2]) pattern.lastIndex = tag.indexOf(value.raw, pattern.lastIndex) + value.raw.length
    if (!result.has(name)) result.set(name, value.text)
  }
  return result
}

function attributeValue(text) {
  const raw = /^("[^"]*"|'[^']*'|[^\s>]+)/.exec(text)?.[0] ?? ''
  return { raw, text: /^["']/.test(raw) ? raw.slice(1, -1) : raw }
}

function nextTag(html, offset) {
  const start = html.indexOf('<', offset)
  if (start < 0) return null
  if (html.startsWith('<!--', start)) {
    const end = html.indexOf('-->', start + 4)
    return { text: '', end: end < 0 ? html.length : end + 3 }
  }
  const end = html.indexOf('>', start + 1)
  return end < 0 ? null : { text: html.slice(start, end + 1), end: end + 1 }
}

function executable(attrs) {
  const type = (attrs.get('type') ?? '').trim().toLowerCase()
  return type === '' || type === 'module' || JAVASCRIPT_TYPES.test(type)
}

function scriptKinds(html) {
  const kinds = []
  // Consume raw-text elements as a whole so their contents cannot become tags.
  let offset = 0
  for (let match = nextTag(html, offset); match; match = nextTag(html, offset)) {
    offset = match.end
    const tag = /^<([a-z][a-z\d:-]*)(?=[\s/>])/i.exec(match.text)
    if (!tag) continue
    const attrs = attributes(match.text.slice(tag[0].length, -1))
    if ([...attrs.keys()].some((name) => /^on.+/.test(name))) kinds.push('inline')
    const opening = /^(script|style|textarea|title)$/i.exec(tag[1])
    if (!opening) continue
    const closing = new RegExp(`</${opening[1]}\\s*>`, 'gi')
    closing.lastIndex = offset
    offset = closing.exec(html) ? closing.lastIndex : html.length
    if (opening[1].toLowerCase() !== 'script') continue
    if (executable(attrs)) kinds.push(sourceKind(attrs))
  }
  return kinds
}

function sourceKind(attrs) {
  if (!attrs.has('src')) return 'inline'
  const src = attrs.get('src').trim()
  return /^(?:[a-z][a-z\d+.-]*:|[/\\]{2})/i.test(src) ? 'external' : 'local'
}

export function lockedScriptReason(file, policyForFile) {
  const policy = policyForFile(file)
  const directives = new Map(policy.split(';').map((part) => {
    const [name, ...values] = part.trim().split(/\s+/)
    return [name, values]
  }))
  const sources = directives.get('script-src') ?? directives.get('default-src') ?? []
  const kinds = scriptKinds(file.toString('utf8'))
  if (kinds.includes('external')) return EXTERNAL_REFUSAL + (sources.includes("'unsafe-inline'") ? '' : '\nAdd this exact first line: <!-- wt-artifact-server: rich -->')
  if (kinds.includes('local') && !sources.includes("'self'")) return LOCAL_REFUSAL
  if (kinds.includes('inline') && !sources.includes("'unsafe-inline'")) return INLINE_REFUSAL
  return null
}
