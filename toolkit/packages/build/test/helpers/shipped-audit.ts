import { readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'

export function* shippedFiles(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = join(dir, entry.name)
    if (entry.isDirectory()) yield* shippedFiles(file)
    else if (entry.isFile()) yield file
  }
}

export function shippedHits(root: string, directory: string, forbidden: (text: string) => boolean) {
  return [...shippedFiles(directory)].filter(file => forbidden(readFileSync(file, 'utf8'))).map(file => relative(root, file))
}

export function rulesPrivateContent(content: string, home: string) {
  const forbidden = ['.claude-work', 'planka', 'atrium', 'embedded-rules']
  return content.includes(home) || /(?<!\d)\d{19}(?!\d)/.test(content) || forbidden.some(word => content.toLowerCase().includes(word))
}
