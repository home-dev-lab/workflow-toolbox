import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { hookSandbox } from './helpers/hook-sandbox.js'
import { fixtureKey, fixtureRoot } from './helpers/fixture-path.js'

let sandbox = hookSandbox()
const mkdirSync = (...args: Parameters<typeof sandbox.fs.mkdirSync>) => sandbox.fs.mkdirSync(...args)
const mkdtempSync = (prefix: string) => sandbox.fs.mkdtempSync(prefix)
const tmpdir = () => fixtureRoot
const rmSync = (...args: Parameters<typeof sandbox.fs.rmSync>) => sandbox.fs.rmSync(...args)
const readFileSync = (path: string, encoding: string) => String(sandbox.fs.readFileSync(path, encoding))
const writeFileSync = (...args: Parameters<typeof sandbox.fs.writeFileSync>) => sandbox.fs.writeFileSync(...args)
const unlinkSync = (path: string) => sandbox.fs.unlinkSync(path)
const symlinkSync = (target: string, path: string) => {
  sandbox.fs.writeFileSync(target, 'outside')
  sandbox.fs.symlinkSync(target, path)
}
beforeEach(() => { sandbox = hookSandbox() })

const roots: string[] = []

afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })))

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'wt-pilot-fidelity-root-')); roots.push(root)
  const bundle = mkdtempSync(join(tmpdir(), 'wt-pilot-fidelity-bundle-')); rmSync(bundle, { recursive: true }); roots.push(bundle)
  mkdirSync(join(root, '.lane'), { recursive: true })
  writeFileSync(join(root, '.lane', 'pilot-report.md'), '## Implemented\n- receipt\n')
  const head = '0123456789abcdef0123456789abcdef01234567'
  const execFileSync = (command: string, argv: string[], options: Record<string, unknown>) => {
    expect(command).toBe('git')
    expect(options).toEqual(argv[0] === 'cat-file' ? { cwd: root, stdio: 'ignore' }
      : { cwd: sandbox.fs.realpathSync(root), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    const responses: Record<string, string> = {
      '["cat-file","-e","0123456789abcdef0123456789abcdef01234567^{commit}"]': '',
      '["rev-parse","HEAD"]': `${head}\n`,
      '["ls-tree","-r","--name-only","HEAD","-z"]': '.lane/pilot-report.md\0',
      '["ls-files","--cached","-z"]': '.lane/pilot-report.md\0',
      '["ls-files","--others","--exclude-standard","-z"]': '',
    }
    const output = responses[JSON.stringify(argv)]
    if (output === undefined) throw new Error(`unexpected git argv ${JSON.stringify(argv)}`)
    return output
  }
  const run = (args: string[]) => sandbox.run('wt-pilot-fidelity.mjs', {}, {}, args, { 'node:child_process': { execFileSync },
    'node:fs': fidelityFiles(),
  })
  const freeze = run(['freeze', '--root', root, '--out-dir', bundle, '--card', '186', '--session', 'sdk-1', '--base', head, '--head', head, '--file', '.lane/pilot-report.md'])
  expect(freeze.status, freeze.stderr).toBe(0)
  return { root, bundle, run }
}

function fidelityFiles() {
  const fs = sandbox.fs
  const linked = (path: string) => !sandbox.entries.has(fixtureKey(path)) && fs.existsSync(path)
  return { ...fs, lstatSync: (path: string) => {
    const stat = fs.lstatSync(path)
    return linked(path) ? { ...stat, isFile: () => false, isSymbolicLink: () => true } : stat
  }, readdirSync: (path: string, options: { withFileTypes?: boolean } = {}) => {
    const names = fs.readdirSync(path) as string[]
    return options.withFileTypes ? names.map(name => ({ name, isDirectory: () => fs.statSync(join(path, name)).isDirectory(),
      isFile: () => !linked(join(path, name)) && fs.statSync(join(path, name)).isFile(), isSymbolicLink: () => linked(join(path, name)) })) : names
  } }
}

describe('wt-pilot-fidelity CLI', () => {
  it('freezes then verifies a lane receipt bundle', () => {
    const { root, bundle, run } = fixture()
    const result = run(['verify', '--root', root, '--dir', bundle, '--require-same-tree', '--require-head'])
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('VERIFIED card=186 session=sdk-1 files=1')
  })

  it('keeps --require-clean-tree as a deprecated alias', () => {
    const { root, bundle, run } = fixture()
    const result = run(['verify', '--root', root, '--dir', bundle, '--require-clean-tree'])
    expect(result.status).toBe(0)
    expect(result.stderr).toContain('deprecated: --require-clean-tree; use --require-same-tree')
  })

  it.each([
    ['tampered', (bundle: string) => writeFileSync(join(bundle, '.lane', 'pilot-report.md'), 'altered\n')],
    ['missing', (bundle: string) => unlinkSync(join(bundle, '.lane', 'pilot-report.md'))],
    ['extra', (bundle: string) => writeFileSync(join(bundle, 'extra.log'), 'unexpected\n')],
    ['symlinked', (bundle: string) => { unlinkSync(join(bundle, '.lane', 'pilot-report.md')); symlinkSync('/outside-root', join(bundle, '.lane', 'pilot-report.md')) }],
    ['escaped manifest path', (bundle: string) => {
      const manifest = JSON.parse(readFileSync(join(bundle, 'fidelity-manifest.json'), 'utf8'))
      manifest.files[0].name = '../escape'
      writeFileSync(join(bundle, 'fidelity-manifest.json'), `${JSON.stringify(manifest)}\n`)
    }],
  ])('refuses %s evidence with a non-zero exit', (_name, mutate) => {
    const { root, bundle, run } = fixture()
    mutate(bundle)
    const result = run(['verify', '--root', root, '--dir', bundle])
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('wt-pilot-fidelity:')
  })

  it('refuses a bundle once the recorded worktree identity changes', () => {
    const { root, bundle, run } = fixture()
    writeFileSync(join(root, '.lane', 'pilot-report.md'), 'changed after freeze\n')
    const result = run(['verify', '--root', root, '--dir', bundle, '--require-clean-tree'])
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('tree identity no longer matches root')
  })
})
