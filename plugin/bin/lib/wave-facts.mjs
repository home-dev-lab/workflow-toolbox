import { CHECK_IDS, boardChecks, unavailable } from './wave-facts-checks.mjs'
import { readSource } from './wave-facts-source.mjs'
import { inspectRepos, commitRefs, ownership } from './wave-facts-git.mjs'
import { pathRefs, symbolRefs, overlaps } from './wave-facts-paths.mjs'
import { writeFacts } from './wave-facts-output.mjs'
import { executeCli, validateOptions } from './wave-facts-cli.mjs'

export { writeFacts }

function cardFacts(card, context) {
  const { repos, out, matches, allCards } = context
  const checks = card.error ? Object.fromEntries(CHECK_IDS.map((name) => [name, unavailable(card.error)]))
    : { ...boardChecks(card, allCards), 'commit-refs': commitRefs(card, repos),
      'path-refs': pathRefs(card, repos, out, matches), 'symbol-refs': symbolRefs(card, repos), ownership: ownership(card, repos) }
  if (card.commentsError) checks['comments-complete'] = unavailable(card.commentsError)
  return { id: card.id, name: card.name, list: card.list ?? null, labels: card.labels ?? [],
    updatedAt: card.updatedAt ?? null, commentsTotal: card.commentsTotal ?? null, commentsRead: card.comments?.length ?? 0, checks }
}

export async function gatherFacts(options) {
  validateOptions(options)
  const source = await readSource(options)
  const repos = inspectRepos(options.repos ?? [])
  const matches = []
  const cards = source.candidates.map((card) => cardFacts(card, { repos, out: options.out, matches, allCards: source.allCards }))
  return { generatedAt: new Date(options.now ?? new Date()).toISOString(), source: source.source,
    repos, lists: source.lists, overlaps: overlaps(matches), cards }
}

export async function runCli(argv, dependencies = {}) {
  return executeCli(argv, dependencies, gatherFacts, writeFacts)
}
