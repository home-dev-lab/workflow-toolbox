const C_ESCAPES: Record<string, number> = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, '\\': 92, '"': 34 }
const quotedOrigin = (raw: string) => raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')

/** Decode the origin field emitted by Git's --show-origin output. */
export function originPath(line: string): string {
  const origin = line.split('\t')[1] ?? ''
  const raw = origin.startsWith('file:') ? origin.slice('file:'.length) : origin
  if (!quotedOrigin(raw)) return raw.replaceAll('\\', '/')
  const bytes: number[] = []
  const chars = Array.from(raw.slice(1, -1))
  for (let i = 0; i < chars.length; i++) {
    const char = chars[i] ?? ''
    if (char !== '\\') {
      bytes.push(...Buffer.from(char, 'utf8'))
      continue
    }
    const octal = /^[0-7]{3}$/.exec(chars.slice(i + 1, i + 4).join(''))
    if (octal) {
      bytes.push(Number.parseInt(octal[0], 8))
      i += 3
    } else {
      const escaped = chars[i + 1] ?? ''
      const code = C_ESCAPES[escaped]
      bytes.push(...(code === undefined ? Buffer.from(escaped, 'utf8') : [code]))
      i += 1
    }
  }
  return Buffer.from(bytes).toString('utf8').replaceAll('\\', '/')
}
