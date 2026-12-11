import { resolve } from 'node:path'
import { done, errorText, unavailable } from './wave-facts-checks.mjs'
import { git } from './host/wave-facts.mjs'

export { git }

function inspectRepo(input) {
  const repo = { name: input.name, path: resolve(input.path), ref: input.ref ?? 'HEAD', sha: null, remotes: [], shallow: false, error: null }
  try {
    if (!input.ref && git(repo, ['rev-parse', '--verify', '--quiet', 'origin/HEAD^{commit}'], [1])) repo.ref = 'origin/HEAD'
    repo.sha = git(repo, ['rev-parse', '--verify', `${repo.ref}^{commit}`]).trim()
    repo.shallow = git(repo, ['rev-parse', '--is-shallow-repository']).trim() === 'true'
    const names = git(repo, ['remote']).trim().split('\n').filter(Boolean)
    repo.remotes = names.flatMap((name) => git(repo, ['remote', 'get-url', '--all', name]).trim().split('\n'))
  } catch (error) { repo.error = errorText(error) }
  return repo
}

export const inspectRepos = (repos) => repos.map(inspectRepo)

export function repoCheck(repos, run) {
  if (!repos.length) return unavailable('provide --repo <name>=<path> to gather repository facts', 'not_done')
  const errors = [], evidence = []
  let result
  for (const repo of repos) {
    try {
      if (repo.error) throw new Error(repo.error)
      const found = run(repo)
      evidence.push(...found.evidence)
      result = found.result === 'warn' ? 'warn' : result ?? found.result
    } catch (error) { errors.push(`${repo.name}: ${errorText(error)}`) }
  }
  if (errors.length) return { ...unavailable(errors.join('; ')), evidence }
  return done(result ?? 'info', evidence.length ? 'repository evidence collected' : 'no matches', evidence)
}

function withUnresolved(checked, unresolved) {
  if (checked.status !== 'done') return checked
  const lines = unresolved.map((sha) => `unresolved commit ${sha}`)
  if (!lines.length) return checked.evidence.length ? checked : { ...checked, reason: 'no commit references' }
  if (!checked.evidence.length) return unavailable(lines.join('; '))
  return { ...checked, reason: `${checked.reason}; ${lines.join('; ')}`, evidence: [...checked.evidence, ...lines] }
}

export function commitRefs(card, repos) {
  const text = [card.description, ...card.comments.map((comment) => comment.text)].join('\n')
  const tokens = [...new Set(text.match(/(?<![a-f0-9])[a-f0-9]{7,40}(?![a-f0-9])/gi) ?? [])]
  const resolvedTokens = new Set()
  const checked = repoCheck(repos, (repo) => {
    const evidence = [], seen = new Set()
    for (const token of tokens) {
      const resolved = git(repo, ['rev-parse', '--verify', '--quiet', `${token}^{commit}`], [1])
      if (!resolved) continue
      resolvedTokens.add(token)
      if (repo.shallow) throw new Error('shallow repository')
      if (seen.has(resolved.trim())) continue
      const sha = resolved.trim()
      seen.add(sha)
      const on = git(repo, ['merge-base', '--is-ancestor', sha, repo.sha], [1]) !== null
      evidence.push(`${sha} ${repo.name}: ${on ? 'on' : 'not on'} ${repo.ref}`)
    }
    return done(evidence.some((line) => line.includes(': on ')) ? 'warn' : 'info', '', evidence)
  })
  return withUnresolved(checked, tokens.filter((token) => token.length === 40 && !resolvedTokens.has(token)))
}

const isDigit = (character) => character !== undefined && character >= '0' && character <= '9'

// A branch or worktree names a card by its full id or by the ten-digit short form. The short form only counts
// when no digit sits next to it: a name carrying another card's full id that shares the prefix is not this card.
function matchingName(name, id) {
  if (name.includes(id)) return true
  const short = id.slice(0, 10)
  for (let at = name.indexOf(short); at !== -1; at = name.indexOf(short, at + 1)) {
    if (!isDigit(name[at - 1]) && !isDigit(name[at + short.length])) return true
  }
  return false
}

function branchOwnership(repo, card) {
  return git(repo, ['for-each-ref', '--format=%(refname) %(objectname) %(committerdate:iso-strict)', 'refs/heads', 'refs/remotes'])
    .trim().split('\n').filter((line) => matchingName(line.split(' ')[0], card.id))
    .map((line) => `${repo.name}: branch ${line}`)
}

function worktreeOwnership(repo, card) {
  const evidence = []
  const fields = git(repo, ['worktree', 'list', '--porcelain', '-z']).split('\0')
  let path, sha
  for (const field of fields) {
    if (field.startsWith('worktree ')) path = field.slice(9)
    if (field.startsWith('HEAD ')) sha = field.slice(5)
    if (field === '' && path && sha) {
      if (matchingName(path, card.id)) evidence.push(`${repo.name}: worktree ${path} ${sha} ${git(repo, ['show', '-s', '--format=%cI', sha]).trim()}`)
      path = null
      sha = null
    }
  }
  return evidence
}

export function ownership(card, repos) {
  return repoCheck(repos, (repo) => {
    const evidence = [...branchOwnership(repo, card), ...worktreeOwnership(repo, card)]
    return done(evidence.length ? 'warn' : 'pass', '', evidence)
  })
}
