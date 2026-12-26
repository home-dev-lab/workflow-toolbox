import { win32 } from 'node:path'
import { expect, it } from 'vitest'
// @ts-expect-error runtime .mjs helper under plugin/bin/lib/host/ has no declaration
import { matchesGuardPath, normalizePushPath, recognizedPushShape } from '../../../../plugin/bin/lib/host/push-guard-identity.mjs'
// @ts-expect-error runtime .mjs helper under plugin/bin/lib/host/ has no declaration
import { isPinnedEngine } from '../../../../plugin/bin/lib/host/push-guard-runtime.mjs'

function authorizationFileName(path: string) { return path.split(/[\\/]/).at(-1) }
function sameGitDirectory(actual: string, expected: string, platform = process.platform) {
  if (platform !== 'win32') return actual === expected
  const aRoot = win32.parse(actual).root
  const eRoot = win32.parse(expected).root
  return aRoot.toLowerCase() === eRoot.toLowerCase() && actual.slice(aRoot.length) === expected.slice(eRoot.length)
}

it('reads the authorization filename with either Git path separator', () => {
  expect(authorizationFileName('C:/repo/.git/worktrees/linked/wt-push-authorized.json')).toBe('wt-push-authorized.json')
  expect(authorizationFileName('C:\\repo\\.git\\worktrees\\linked\\wt-push-authorized.json')).toBe('wt-push-authorized.json')
})

it('compares canonical git directories without folding case on a case-sensitive filesystem', () => {
  expect(sameGitDirectory('/repo/.git/worktrees/linked', '/repo/.git/worktrees/LINKED', 'linux')).toBe(false)
  expect(sameGitDirectory('/repo/.git/worktrees/linked', '/repo/.git/worktrees/linked', 'linux')).toBe(true)
  expect(sameGitDirectory('C:\\repo\\linked', 'c:\\repo\\linked', 'win32')).toBe(true)
  expect(sameGitDirectory('C:\\repo\\linked', 'c:\\repo\\LINKED', 'win32')).toBe(false)
  expect(sameGitDirectory('\\\\SERVER\\share\\linked', '\\\\server\\share\\linked', 'win32')).toBe(true)
})

it('pins the loaded engine, accepting Windows drive and UNC case but not a foreign tree', () => {
  expect(isPinnedEngine('C:\\Repo\\bin\\wt-push-scope-check.mjs', 'c:\\Repo', 'win32')).toBe(true)
  expect(isPinnedEngine('\\\\SERVER\\share\\guard\\bin\\wt-push-scope-check.mjs', '\\\\server\\share\\guard', 'win32')).toBe(true)
  expect(isPinnedEngine('C:\\foreign\\bin\\wt-push-scope-check.mjs', 'C:\\Repo', 'win32')).toBe(false)
  expect(isPinnedEngine('/repo/bin/wt-push-scope-check.mjs', '/Repo', 'linux')).toBe(false)
  expect(isPinnedEngine('/repo/bin/wt-push-scope-check.mjs', '/repo', 'linux')).toBe(true)
})

it('uses raw guarded tokens when a recognised URL path is mis-parsed', () => {
  const url = 'https://example.invalid/home-dev-lab/workflow-toolbox.git/another'
  expect(matchesGuardPath(url, ['home-dev-lab/workflow-toolbox'], undefined, () => 'other/repo')).toBe(true)
  expect(matchesGuardPath('https://example.invalid/home-dev-lab/workflow-toolbox-private.git', ['home-dev-lab/workflow-toolbox'], undefined, () => 'other/repo')).toBe(false)
  expect(matchesGuardPath('https://example.invalid/home-dev-lab%20workflow-toolbox.git', ['home-dev-lab/workflow-toolbox'], undefined, () => 'other/repo')).toBe(false)
})

it('recognises the documented transports and validates the entire authority', () => {
  for (const scheme of ['ssh', 'git', 'http', 'https', 'ftp', 'ftps']) {
    expect(normalizePushPath(`${scheme}://user@host.example:443/other/repo.git`)).toBe('other/repo')
  }
  expect(normalizePushPath('file:///tmp/other/repo.git')).toBe('tmp/other/repo')
  expect(normalizePushPath('file://localhost/tmp/other/repo.git')).toBe('tmp/other/repo')
  for (const url of ['nebula://host.example/other/repo.git', 'https://bad_host.example/other/repo.git', 'https://256.256.256.256/other/repo.git', 'ssh://[not-ipv6]/other/repo.git', 'https://host.example:99999/other/repo.git']) {
    expect(recognizedPushShape(url), url).toBe(false)
  }
})

it('normalizes URL path identity with host aliases, ports, decoding and segment boundaries', () => {
  const urls = ['https://GITHUB.com:443/home-dev-lab/workflow-toolbox.git/', 'ssh://git@ssh.github.com:443/home-dev-lab/workflow-toolbox.git', 'git@alias:home-dev-lab//workflow-toolbox', 'ssh://git@github.com:22/home-dev-lab%2Fworkflow-toolbox.git']
  for (const url of urls) expect(normalizePushPath(url)).toBe('home-dev-lab/workflow-toolbox')
  for (const url of ['C:\\Users\\x\\home-dev-lab\\workflow-toolbox.git', 'D:/repos\\home-dev-lab\\workflow-toolbox.git']) {
    expect(matchesGuardPath(url, ['home-dev-lab/workflow-toolbox']), url).toBe(true)
  }
  expect(normalizePushPath('C:\\Users\\x\\home-dev-lab\\workflow-toolbox.git')).toBe('c:/users/x/home-dev-lab/workflow-toolbox')
  expect(matchesGuardPath('C:\\Users\\x\\home-dev-lab\\workflow-toolbox-private.git', ['home-dev-lab/workflow-toolbox'])).toBe(false)
  expect(normalizePushPath('git@alias:home-dev-lab/workflow-toolbox-private.git')).not.toBe('home-dev-lab/workflow-toolbox')
  expect(matchesGuardPath('ssh://git@alias:443/a/home-dev-lab/workflow-toolbox.git', ['home-dev-lab/workflow-toolbox'])).toBe(true)
  expect(matchesGuardPath('ssh://git@alias:443/a/home-dev-lab/workflow-toolbox-private.git', ['home-dev-lab/workflow-toolbox'])).toBe(false)
})

it.each([
  ['git@[0:0:0:0:0:ffff:140.82.112.3]:home-dev-lab/workflow-toolbox.git', 'home-dev-lab/workflow-toolbox'],
  ['git@[2001:db8::1]:x/y.git', 'x/y'],
  ['git@[2001:db8::1:22]:x/y.git', 'x/y'],
  ['git@[host.example]:x/y.git', 'x/y'],
  ['[example.com:2222]:x/y.git', 'x/y'],
  ['ssh://git@[::1]:22/x/y.git', 'x/y'],
])('normalizes the repository path after a bracketed host in %s', (url, path) => {
  expect(normalizePushPath(url)).toBe(path)
})

it('fails closed on an unterminated bracketed scp-like host', () => {
  const url = 'git@[0:0:0:0:0:ffff:140.82.112.3:x/y.git'
  expect(() => normalizePushPath(url)).toThrow(`unmeasurable push URL: ${url}`)
})

it('resolves dot segments and decoded spellings to one guarded repository path', () => {
  for (const url of ['https://github.com/home-dev-lab/workflow-toolbox.git/.', 'https://github.com/home-dev-lab/./workflow-toolbox.git', 'https://github.com/home-dev-lab/x/../workflow-toolbox.git', 'https://github.com/home-dev-lab/%2e/workflow-toolbox.git', 'https://github.com/home-dev-lab/x/%2e%2e/workflow-toolbox.git']) {
    expect(normalizePushPath(url)).toBe('home-dev-lab/workflow-toolbox')
  }
})

it('rejects ambiguous URL syntax before comparing repository identities', () => {
  for (const url of ['ext::sh -c true', 'fd::7', 'x::anything', '/repo/../../elsewhere', '/repo?query', '/repo#fragment']) {
    expect(() => normalizePushPath(url)).toThrow(`unmeasurable push URL: ${url}`)
  }
})

it('rejects a climb above a deep Windows drive root without relying on temp-path depth', () => {
  const bare = 'C:/Users/runneradmin/AppData/Local/Temp/wt-hook-x/home-dev-lab/workflow-toolbox.git'
  const url = `${bare}/${'../'.repeat(bare.split('/').length + 2)}escape`
  expect(() => normalizePushPath(url)).toThrow(`unmeasurable push URL: ${url}`)
  // The old fixed six-parent case stayed inside this drive and could not exercise the refusal.
  expect(normalizePushPath(`${bare}/../../../../../../escape`)).toBe('c:/users/runneradmin/escape')
})

it('refuses a Windows path that climbs across its drive root', () => {
  expect(() => normalizePushPath('C:/repo/../../escape')).toThrow('unmeasurable push URL: C:/repo/../../escape')
})
