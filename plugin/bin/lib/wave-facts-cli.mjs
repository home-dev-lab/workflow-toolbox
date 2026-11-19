import { resolve } from 'node:path'
import { WaveUsageError } from './wave-facts-source.mjs'
import { errorText } from './wave-facts-checks.mjs'
import { inspectHelpRequest } from './cli-help.mjs'

const HELP = `wt-wave-facts — read-only wave preparation facts

Usage: node wt-wave-facts.mjs --out <dir> (--cards <id>[,<id>...] | --cards-file <export.json>)
  --repo <name>=<path>[@<ref>]  Repeatable; first repository is the wave target.
  --board-url <url> --board-id <id>  Live board connection overrides.
  --now <ISO>  Deterministic report clock.
Writes facts.json, facts.md and tree snapshots beneath --out.
Exit: 0 gathered, 2 usage error, 4 partial facts, 1 unexpected failure.
`

function showHelp(argv, dependencies) {
  const verdict = inspectHelpRequest(argv, { booleanFlags: [],
    valueFlags: ['--out', '--cards', '--cards-file', '--repo', '--board-url', '--board-id', '--now'] })
  if (verdict.kind === 'unknown-option') throw new WaveUsageError(`unknown option ${verdict.token}; use --help for supported options`)
  if (verdict.kind === 'help') (dependencies.stdout ?? ((text) => process.stdout.write(text)))(HELP)
  return verdict.kind === 'help'
}

function repoOption(value) {
  const match = /^([A-Za-z0-9_-][A-Za-z0-9._-]*)=(.+)$/.exec(value)
  if (!match) throw new WaveUsageError('use --repo <name>=<path>[@<ref>] with a filename-safe name')
  const at = match[2].lastIndexOf('@')
  const path = at > 0 ? match[2].slice(0, at) : match[2]
  const ref = at > 0 ? match[2].slice(at + 1) : undefined
  if (ref !== undefined && (!ref || ref.startsWith('-'))) throw new WaveUsageError('provide a non-option git ref after @ in --repo')
  return { name: match[1], path: resolve(path), ...(ref ? { ref } : {}) }
}

function validateCards(options) {
  if (!options.out) throw new WaveUsageError('provide --out <dir>')
  if (Boolean(options.cardsFile) === Boolean(options.cards)) throw new WaveUsageError('provide exactly one of --cards <ids> or --cards-file <export.json>')
  if (options.cards && (!options.cards.length || options.cards.some((id) => typeof id !== 'string' || !/^[A-Za-z0-9._-]+$/.test(id)))) {
    throw new WaveUsageError('provide at least one non-empty card id with --cards <id>[,<id>...]')
  }
}

export function validateOptions(options) {
  validateCards(options)
  if (options.now !== undefined && !Number.isFinite(new Date(options.now).getTime())) throw new WaveUsageError('provide --now as a valid ISO timestamp')
  const repos = options.repos ?? []
  if (new Set(repos.map((repo) => repo.name)).size !== repos.length) throw new WaveUsageError('use distinct --repo names')
  if (repos.some((repo) => !/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(repo.name))) throw new WaveUsageError('use filename-safe --repo names')
}

export function parseArgs(argv) {
  const options = { repos: [] }
  const flags = { '--out': 'out', '--cards-file': 'cardsFile', '--board-url': 'boardUrl', '--board-id': 'boardId', '--now': 'now' }
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index], value = argv[index + 1]
    if (!value || value.startsWith('--')) throw new WaveUsageError(`provide a value for ${flag}; use --out <dir> and --cards or --cards-file`)
    if (flag === '--repo') options.repos.push(repoOption(value))
    else if (flag === '--cards') options.cards = [...new Set(value.split(',').map((id) => id.trim()))]
    else if (flags[flag]) {
      if (options[flags[flag]] !== undefined) throw new WaveUsageError(`provide ${flag} only once`)
      options[flags[flag]] = value
    } else throw new WaveUsageError(`unknown option ${flag}; use --out, --cards, --cards-file, --repo, --board-url, --board-id or --now`)
  }
  validateOptions(options)
  return options
}

export async function executeCli(argv, dependencies, gatherFacts, writeFacts) {
  try {
    if (showHelp(argv, dependencies)) return 0
    const options = parseArgs(argv)
    const facts = await gatherFacts({ ...options, ...dependencies })
    writeFacts(facts, options.out)
    return facts.cards.some((card) => Object.values(card.checks).some((check) => check.status === 'impossible')) ? 4 : 0
  } catch (error) {
    const print = dependencies.stderr ?? ((text) => process.stderr.write(`${text}\n`))
    print(`wave facts: ${errorText(error)}`)
    return error instanceof WaveUsageError ? 2 : 1
  }
}
