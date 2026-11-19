import { posix } from 'node:path'
import { git, repoCheck } from './wave-facts-git.mjs'
import { done, errorText, unavailable } from './wave-facts-checks.mjs'
import { writeOutput } from './wave-facts-output.mjs'
import { GIT_PATH_SEPARATOR, GIT_BACKSLASH } from './host/wave-facts.mjs'

export function isPath(token) {
  return token.includes(GIT_PATH_SEPARATOR) || /\.(?:mjs|js|ts|tsx|json|md|sh|py|yml|yaml)(?::\d+(?::\d+)?)?$/i.test(token)
}

function cleanPathToken(token) {
  let end = token.length
  while (end > 0 && ')]},;.!?'.includes(token[end - 1])) end -= 1
  return token.slice(0, end).replace(/^[([{]+/, '').replace(/:\d+(?::\d+)?$/, '')
}

export function pathTokens(description) {
  const tokens = String(description).split(/[\s`"'<>]+/).map(cleanPathToken)
  return [...new Set(tokens.filter((token) => isPath(token) && !token.includes('://')))]
}

function safePath(path) {
  return !path.startsWith(GIT_PATH_SEPARATOR) && !path.includes(GIT_BACKSLASH)
    && path.split(GIT_PATH_SEPARATOR).every((part) => part !== '..' && part !== '.' && part !== '')
}

function repoPaths(repo) {
  const paths = git(repo, ['ls-tree', '-r', '--name-only', '-z', repo.sha]).split('\0').filter(Boolean)
  if (paths.length > 100_000) throw new Error('tree exceeds bounded 100000-path lookup')
  return paths
}

function snapshot(repo, path, budget) {
  const size = Number(git(repo, ['cat-file', '-s', `${repo.sha}:${path}`]).trim())
  if (size > 200 * 1024) return `${repo.name}:${path}: snapshot skipped (over 200 KB)`
  const text = git(repo, ['show', `${repo.sha}:${path}`], [], null)
  const destination = `tree/${repo.name}/${path}`
  writeOutput(budget.out, destination, text)
  budget.count += 1
  return `${repo.name}:${path}: snapshot ${destination}`
}

function collectPaths(card, repo, budget) {
  if (repo.error) throw new Error(repo.error)
  const tree = repoPaths(repo), found = new Set(), evidence = []
  for (const token of pathTokens(card.description)) {
    const matches = tree.filter((path) => token.includes(GIT_PATH_SEPARATOR) ? path === token : posix.basename(path) === token)
    for (const path of matches) {
      if (safePath(path)) found.add(path)
    }
    evidence.push(`${token} ${repo.name}: ` + (matches.length ? matches.join(', ') : `absent at ${repo.ref}`))
  }
  for (const path of found) {
    evidence.push(budget.count < 20 ? snapshot(repo, path, budget) : `${repo.name}:${path}: snapshot skipped (20-file limit)`)
  }
  return { repo: repo.name, paths: [...found], evidence }
}

function addUnresolvedPaths(card, target, matches) {
  const resolved = new Set(matches.filter((match) => match.card === card.id)
    .flatMap((match) => match.paths.flatMap((path) => [path, posix.basename(path)])))
  const paths = pathTokens(card.description).filter((token) => !resolved.has(token) && safePath(token))
  matches.push({ card: card.id, repo: target.name, paths })
}

export function pathRefs(card, repos, out, matches) {
  if (!repos.length) return unavailable('provide --repo <name>=<path> to gather repository facts', 'not_done')
  const errors = [], evidence = [], present = []
  const budget = { out, count: 0 }
  for (const repo of repos) {
    try {
      const found = collectPaths(card, repo, budget)
      evidence.push(...found.evidence)
      if (found.paths.length) present.push(repo.name)
      matches.push({ card: card.id, repo: repo.name, paths: found.paths })
    } catch (error) { errors.push(`${repo.name}: ${errorText(error)}`) }
  }
  addUnresolvedPaths(card, repos[0], matches)
  if (errors.length) return { ...unavailable(errors.join('; ')), evidence }
  if (!pathTokens(card.description).length) return done('warn', 'no path references', evidence)
  if (present.includes(repos[0].name)) return done('pass', 'named paths present in target repo', evidence)
  if (present.length) return done('fail', `named paths live in ${present.join(', ')}`, evidence)
  return done('warn', 'named paths absent from all repos', evidence)
}

export function symbolTokens(description) {
  return [...new Set([...description.matchAll(/(?<!`)`([^`\s]{4,60})`(?!`)/g)].map((match) => match[1])
    .filter((token) => !isPath(token) && !/^[a-f0-9]{7,40}$/i.test(token)))]
}

const SYMBOL_CAP = 10

export function symbolRefs(card, repos) {
  const all = symbolTokens(card.description), tokens = all.slice(0, SYMBOL_CAP)
  const checked = repoCheck(repos, (repo) => {
    if (repo.shallow && tokens.length) throw new Error('shallow repository')
    const evidence = tokens.map((token) => {
      const counts = git(repo, ['grep', '--no-color', '-c', '-F', '-e', token, repo.sha, '--'], [1]) ?? ''
      const total = counts.split('\n').reduce((sum, line) => sum + Number(/:(\d+)$/.exec(line)?.[1] ?? 0), 0)
      const history = git(repo, ['log', '--no-color', '--all', '--oneline', '--no-textconv', '--no-ext-diff', '-n', '5', '-S' + token, '--']).trim()
      return `${token} ${repo.name}: ${total} hits at ${repo.ref}; history: ${history || 'none'}`
    })
    return done('info', '', evidence)
  })
  if (all.length <= SYMBOL_CAP || checked.status !== 'done') return checked
  const omitted = all.slice(SYMBOL_CAP).map((token) => `omitted symbol: ${token}`)
  return { status: 'not_done', result: null, reason: `evaluated ${SYMBOL_CAP} of ${all.length} symbols`, evidence: [...checked.evidence, ...omitted] }
}

export function overlaps(matches) {
  const grouped = new Map()
  for (const match of matches) {
    for (const path of match.paths) {
      const key = JSON.stringify([match.repo, path])
      if (!grouped.has(key)) grouped.set(key, { path, repo: match.repo, cards: new Set() })
      grouped.get(key).cards.add(match.card)
    }
  }
  return [...grouped.values()].filter((entry) => entry.cards.size > 1)
    .map((entry) => ({ ...entry, cards: [...entry.cards] }))
}
