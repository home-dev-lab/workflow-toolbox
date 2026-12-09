// A checked target always retains its host, including when GH_HOST is inherited.
export function assertGithubHost(env = process.env) {
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === 'GH_HOST' && value && value.toLowerCase() !== 'github.com') {
      throw new Error(`${key}=${value} differs from push host github.com; run with GH_HOST=github.com and retry`)
    }
  }
}

export function githubArgs(repository, args) {
  if (!/^github\.com\/[\w.-]+\/[\w.-]+$/i.test(repository)) throw new Error(`unchecked GitHub target ${repository}`)
  if (args[0] === 'repo') return ['repo', 'view', repository, ...args.slice(3)]
  if (args[0] === 'api') return ['api', '--hostname', 'github.com', ...args.slice(1).map((arg) => arg.replace('repos/github.com/', 'repos/'))]
  const offset = args[0] === 'run' && (args[1] === 'list' || args[2]?.startsWith('--')) ? 2 : 3
  return [...args.slice(0, offset), '-R', repository, ...args.slice(offset)]
}

export function defaultBranchHead(readGh, repository) {
  const answer = JSON.parse(readGh(githubArgs(repository, ['api', `repos/${repository}/commits/HEAD`])))
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(answer?.sha)) throw new Error('cannot identify default branch head; run gh api repos/{owner}/{repo}/commits/HEAD and retry')
  return answer.sha
}
