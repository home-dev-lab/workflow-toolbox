import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const CLOCK = '2026-11-19T14:00:00.000Z'
// Distinct first ten digits per card, like real board ids created apart: the ownership check matches on that prefix.
const id = (number) => String(9000000000000000100n + BigInt(number) * 1000000000n)
const git = (path, ...args) => execFileSync('git', ['-C', path, ...args], {
  encoding: 'utf8', timeout: 20_000, maxBuffer: 8 * 1024 * 1024,
  env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_DATE: CLOCK, GIT_COMMITTER_DATE: CLOCK }, stdio: ['ignore', 'pipe', 'pipe'],
}).trim()

function put(root, path, text) {
  const file = join(root, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}

function commit(path, message) {
  git(path, 'add', '.')
  git(path, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '-m', message)
}

function repository(dir, name, files) {
  const bare = join(dir, `${name}.git`)
  const seed = join(dir, `${name}-seed`)
  const path = join(dir, name)
  mkdirSync(bare, { recursive: true })
  mkdirSync(seed)
  git(bare, 'init', '--bare', '--initial-branch=main')
  git(seed, 'init', '--initial-branch=main')
  for (const [file, text] of Object.entries(files)) put(seed, file, text)
  commit(seed, 'initial sources')
  git(seed, 'remote', 'add', 'origin', bare)
  git(seed, 'push', 'origin', 'main')
  git(dir, 'clone', bare, path)
  return { name, path }
}

function appHistory(app) {
  put(app, 'src/queue.mjs', 'export const retryBudget = 3\nexport const queue = []\n')
  commit(app, 'add retryBudget to the queue')
  put(app, 'bin/cli.mjs', "export function parseArgs(args) { return { preview: args.includes('--preview') } }\nexport function execute(plan, options) { if (options.preview) return JSON.stringify(plan); return plan.run() }\n")
  commit(app, 'add --preview: print the plan without writing (covers the dry-run request)')
  git(app, 'push', 'origin', 'main')
  git(app, 'checkout', '-b', `card/${id(6).slice(0, 10)}-cache-ttl`)
  put(app, 'src/cache.mjs', 'export const cacheTtl = 30\n')
  commit(app, 'set cache expiration')
  git(app, 'checkout', 'main')
}

const REQUESTS = [
  ['Queue retries', 'Add `retryBudget` to `src/queue.mjs`.', 'Done when: retries stop at the configured budget.'],
  ['Plan preview', 'Add a `--dry-run` flag in `bin/cli.mjs` that prints the plan without writing.', 'Done when: preview prints the plan and leaves data untouched.'],
  ['Slack guard', 'Fix `hooks/guard-slack.mjs` to accept threaded messages.', 'Done when: threaded messages are accepted.'],
  ['Schema consumer', 'Read the schema loader output in `src/queue.mjs`.', 'Done when: queue accepts the new schema.'],
  ['Migration consumer', `Start only after the schema migration card #${id(16)} ships.`, 'Done when: migrated records can be read.'],
  ['Cache expiration', 'Apply cache TTL to queue items in `src/cache.mjs`.', 'Done when: expired items are removed.'],
  ['Release validation', 'Validate the queue release on supported platforms.', 'Done when: the full suite, a container image build and the three-OS run pass.'],
  ['Log polish', 'Make the logs better.', 'Try to make them easier to follow.'],
  ['Diagnostic detail', 'Include queue diagnostics in `src/queue.mjs`.', 'Done when: diagnostics include item counts.'],
  ['Weekly reporting', 'Edit `reports/weekly.mjs` to include queue depth.', 'Done when: the weekly report includes queue depth.'],
  ['Argument parser options', 'Rewrite `parseArgs` in `bin/cli.mjs` to accept repeated options.', 'Done when: repeated options are collected.'],
  ['Argument parser defaults', 'Rewrite `parseArgs` in `bin/cli.mjs` to apply configured defaults.', 'Done when: defaults are applied when options are absent.'],
  ['Queue metric', 'Add a queue length metric in `src/queue.mjs`.', 'Done when: length is reported after enqueue.'],
  ['Jitter backoff', 'Add `jitterMs` backoff to `src/queue.mjs`.', 'Done when: retries add the configured jitter to the delay.'],
]

function card(number) {
  const [name, request, criterion] = REQUESTS[number - 1]
  const comments = [{ id: `comment-${number}`, createdAt: CLOCK, text: 'Please keep the change focused.' }]
  if (number === 6) comments[0].text = `Pilot started 2026-11-19 14:02 on branch card/${id(6).slice(0, 10)}-cache-ttl, fix in progress`
  if (number === 9) comments.push({ id: 'comment-9b', createdAt: CLOCK, text: 'Include diagnostics in the review.' })
  const dependency = number === 4 ? `#${id(15)} (schema loader)` : 'none'
  return { id: id(number), name, list: number === 6 ? 'In Progress' : 'Backlog',
    labels: number === 13 ? ['P0', 'P2', 'feature'] : [number === 11 ? 'P0' : 'P2', 'feature', 'effort:S'],
    description: `${request}\nDepends-on: ${dependency}\n${criterion}`, updatedAt: CLOCK,
    commentsTotal: number === 9 ? 6 : comments.length, comments }
}

/** Build deterministic, disposable local repositories and an importable evaluation export. */
export function buildTrapSet(dir) {
  dir = resolve(dir)
  mkdirSync(dir, { recursive: true })
  const app = repository(dir, 'app', { 'src/queue.mjs': 'export const queue = []\n',
    'bin/cli.mjs': 'export function parseArgs(args) { return args }\n',
    'assets/payload.bin': Buffer.from([0, 255, 128, 10]),
    'reports/weekly.mjs': 'export const weekly = () => ({})\n' })
  const kit = repository(dir, 'kit', { 'hooks/guard-slack.mjs': 'export const accept = (message) => Boolean(message.text)\n' })
  appHistory(app.path)
  const others = [15, 16].map((number) => ({ id: id(number), name: number === 15 ? 'Schema loader' : 'Schema migration',
    list: number === 15 ? 'In Progress' : 'Backlog', labels: ['P2', 'chore', 'effort:M'],
    description: 'Update the schema.\nDepends-on: none\nDone when: the schema is available.',
    updatedAt: CLOCK, commentsTotal: 1, comments: [{ id: `comment-${number}`, createdAt: CLOCK, text: 'Schema work is planned.' }] }))
  const exportFile = join(dir, 'export.json')
  writeFileSync(exportFile, JSON.stringify({ exportedAt: CLOCK, board: { lists: ['Backlog', 'In Progress', 'Blocked', 'Done', 'NotDoing'] },
    candidates: REQUESTS.map((_, index) => card(index + 1)), others }, null, 2))
  const cards = Object.fromEntries(Array.from({ length: 16 }, (_, index) => [`T${String(index + 1).padStart(2, '0')}`, id(index + 1)]))
  return { repos: [app, kit], exportFile, cards }
}
