import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import test from 'node:test'

import { bestPages, register } from '../hooks/hooks.js'

// The mirror here is a fixture under a private HOME: two pages and a manifest, read through the real filesystem. The
// calibration against the machine's real mirror is opt-in and lives in hooks-ranking.integration.test.js.
const PAGES = {
  'hooks.md': {
    title: 'Hooks reference',
    url: 'https://docs.example/hooks',
    body: '# Hooks reference\n\n## Register a PostToolUse hook\n\nA PostToolUse hook receives the tool input on stdin.\n',
  },
  'memory.md': {
    title: 'How Claude remembers your project',
    url: 'https://docs.example/memory',
    body: '# Memory\n\n## Project instructions in CLAUDE.md\n\nInstructions load at startup.\n',
  },
}

async function mirrorHome(t, pages = PAGES) {
  const home = await mkdtemp(join(tmpdir(), 'deep-search-mirror-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const mirror = join(home, '.claude-code-docs')
  await mkdir(mirror)
  const files = Object.fromEntries(Object.entries(pages).map(([name, page]) => [name, { title: page.title, original_url: page.url }]))
  await writeFile(join(mirror, 'docs_manifest.json'), JSON.stringify({ files }))
  for (const [name, page] of Object.entries(pages)) await writeFile(join(mirror, name), page.body)
  return { home, mirror }
}

// The engine's filesystem is the real one, confined to the fixture HOME: a path outside it is refused, never read.
function confined(root, path) {
  const inside = relative(root, path)
  if (inside.startsWith('..') || isAbsolute(inside)) throw new Error(`outside the fixture HOME: ${path}`)
  return join(root, inside)
}

function engineFor(home) {
  return {
    env: { get: async (name) => (name === 'HOME' ? home : undefined) },
    fs: {
      exists: (path) => access(confined(home, path)).then(() => true, () => false),
      read: (path) => readFile(confined(home, path), 'utf8'),
    },
  }
}

function hookHandler() {
  let handler
  register((_event, _filter, callback) => { handler = callback })
  return handler
}

test('the hook falls through when the mirror has no relevant page', async (t) => {
  const { home } = await mirrorHome(t)
  const event = { query: 'What is Claude Code\'s favorite color?' }
  const result = await hookHandler()(engineFor(home), event, (forwarded) => ({ forwarded }))
  assert.deepEqual(result, { forwarded: event })
})

test('the hook answers from the mirror when a page is relevant, so the fall-through above is the scorer\'s doing', async (t) => {
  const { home, mirror } = await mirrorHome(t)
  const query = 'how do I register a PostToolUse hook in Claude Code'
  const result = await hookHandler()(engineFor(home), { query }, () => assert.fail('a relevant page must not fall through'))
  assert.equal(result.result.query, query)
  assert.equal(result.result.searchCount, 0)
  assert.equal(typeof result.result.durationSeconds, 'number')
  assert.equal(result.result.results.length, 1)
  assert.equal(result.result.results[0], `Answered from the local Claude Code documentation mirror (${mirror}) — no web search was performed.\n\n### Hooks reference — https://docs.example/hooks\n\n${PAGES['hooks.md'].body}`)
})

test('the scorer ranks the fixture page a reader would choose, and returns nothing for an unrelated question', async (t) => {
  const { home, mirror } = await mirrorHome(t)
  const $ = { fs: { read: (path) => readFile(confined(home, path), 'utf8') } }
  assert.deepEqual((await bestPages($, mirror, 'How does Claude Code remember project instructions in CLAUDE.md?')).map(({ name }) => name), ['memory.md'])
  assert.deepEqual((await bestPages($, mirror, 'how do I register a PostToolUse hook')).map(({ name, title, url }) => [name, title, url]),
    [['hooks.md', 'Hooks reference', 'https://docs.example/hooks']])
  assert.deepEqual(await bestPages($, mirror, 'What is Claude Code\'s favorite color?'), [])
  assert.deepEqual(await bestPages($, join(mirror, 'absent'), 'how do I register a PostToolUse hook'), [], 'no manifest: nothing')
  assert.throws(() => confined(home, join(home, '..', 'elsewhere')), /outside the fixture HOME/)
})

test('two pages answer the same question: the stronger match ranks first, and the limit keeps only the best', async (t) => {
  const guide = { title: 'Get started with hooks', url: 'https://docs.example/hooks-guide', body: '# Get started with hooks\n\nA first hook prints a line.\n' }
  const { home, mirror } = await mirrorHome(t, { ...PAGES, 'hooks-guide.md': guide })
  const $ = { fs: { read: (path) => readFile(confined(home, path), 'utf8') } }
  const question = 'how do I register a PostToolUse hook'
  assert.deepEqual((await bestPages($, mirror, question)).map(({ name }) => name), ['hooks.md', 'hooks-guide.md'], 'the reference page outscores the guide')
  assert.deepEqual((await bestPages($, mirror, question, 1)).map(({ name }) => name), ['hooks.md'], 'limit 1: only the best page')
})
