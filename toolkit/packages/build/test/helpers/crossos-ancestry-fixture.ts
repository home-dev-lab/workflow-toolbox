import { join } from 'node:path'
import { expect } from 'vitest'
import { fakeGit } from './fake-git.js'

const result = (stdout: string, status = 0) => ({ stdout, status, cwd: '/selected', stderr: '' })
export function ancestryFixture(history: string, host = true) {
  const dir = '/selected', base = 'a'.repeat(40), tip = 'b'.repeat(40)
  const sha = 'c'.repeat(40)
  const responses = {
    '["rev-parse","--absolute-git-dir"]': result('/selected/.git\n'),
    '["rev-parse","--git-common-dir"]': result('.git\n'),
    [JSON.stringify(['rev-parse', '--verify', '--end-of-options', `${sha}^{commit}`])]: result(`${sha}\n`),
    '["rev-parse","--verify","--end-of-options","refs/heads/develop^{commit}"]': result(`${history === 'equal' ? sha : tip}\n`, history === 'missing' ? 128 : 0),
    [JSON.stringify(['merge-base', '--is-ancestor', history === 'equal' ? sha : tip, sha])]: result('', ['host behind', 'docs behind', 'diverged'].includes(history) ? 1 : history === 'error' ? 128 : 0),
    '["rev-parse","--show-toplevel"]': result(`${dir}\n`),
    [JSON.stringify(['rev-list', '--parents', '-n', '1', sha])]: result(`${sha} ${base}${history === 'second parent' ? ` ${tip}` : ''}\n`),
    [JSON.stringify(['diff', '--name-only', '--no-renames', '-z', base, sha])]: result(host ? 'plugin/bin/host.mjs\0' : 'README.md\0'),
    [JSON.stringify(['show', `${sha}:.github/cross-os-host-layer.json`])]: result('{"version":1,"entries":[{"glob":"plugin/**","why":"host"}]}'),
    [JSON.stringify(['rev-list', '--end-of-options', `public/main..${sha}`, '--'])]: result(`${sha}\n`),
  }
  if (history === 'error') responses[JSON.stringify(['merge-base', '--is-ancestor', tip, sha])]!.stderr = 'history unavailable'
  const git = fakeGit(responses)
  const io = { join, run(program: string, args: string[], options: { cwd: string }) {
    expect(options).toEqual({ cwd: dir })
    return git.run(program, args, options)
  }, exists() { throw new Error('unexpected filesystem lookup') } }
  return { dir, base, tip, host: sha, docs: sha, io, calls: git.calls }
}
