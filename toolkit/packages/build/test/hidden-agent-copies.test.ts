// A project copy of a pilot definition is started instead of the profile's one. These tests pin who is
// told, and when nothing is said.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { sealedPluginCliEnv } from './helpers/sealed-plugin-cli-env.js'
import { privateNodeRun } from './helpers/private-adopt-run.js'

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const HELPER = pathToFileURL(join(REPO_ROOT, 'plugin/bin/lib/host/adopt-placement.mjs')).href
const HOOK = join(REPO_ROOT, 'plugin/bin/wt-adopt-check-hook.mjs')
const INSTALLER = join(REPO_ROOT, 'plugin/skills/adopt/scripts/install.mjs')
const { hiddenAgentCopies, hiddenAgentCopiesMessage } = (await import(HELPER)) as {
  hiddenAgentCopies: (scope: { cwd: string, configDir: string, home?: string }) => string[]
  hiddenAgentCopiesMessage: (scope: { cwd: string, configDir: string }) => string | null
}

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'wt-hidden-agents-')))
  roots.push(root)
  const scope = { cwd: join(root, 'repo', 'packages', 'one'), configDir: join(root, 'cfg') }
  mkdirSync(scope.cwd, { recursive: true })
  mkdirSync(join(root, 'repo', '.git'))
  return { root, repo: join(root, 'repo'), scope }
}

function writeAgent(dir: string, name: string, version: string | null, body = 'text'): string {
  mkdirSync(dir, { recursive: true })
  const file = join(dir, name)
  const banner = version ? `<!-- installed from workflow-toolbox v${version} · content sha256:000000000000 -->\n` : ''
  writeFileSync(file, `---\nname: ${name.replace('.md', '')}\n---\n${banner}${body}\n`)
  return file
}

const agents = (base: string): string => join(base, '.claude', 'agents')

describe('which hidden copies are named', () => {
  it('names both files and both versions when the repository root holds an older copy', () => {
    const { repo, scope } = fixture()
    const used = writeAgent(agents(repo), 'pilot.md', '0.181.0')
    const common = writeAgent(join(scope.configDir, 'agents'), 'pilot.md', '0.207.0')
    expect(hiddenAgentCopies(scope)).toEqual([`${used} (v0.181.0) hides ${common} (v0.207.0)`])
  })

  it('reports the closest copy, and a hand-written one as having no version line', () => {
    const { repo, scope } = fixture()
    writeAgent(agents(repo), 'pilot.md', '0.181.0')
    const closest = writeAgent(agents(scope.cwd), 'pilot.md', null)
    writeAgent(join(scope.configDir, 'agents'), 'pilot.md', '0.207.0')
    expect(hiddenAgentCopies(scope)).toEqual([expect.stringContaining(`${closest} (no version line) hides`)])
  })

  it('reports every one of the four definitions', () => {
    const { repo, scope } = fixture()
    for (const name of ['pilot.md', 'pilot-watchdog.md', 'pilot-orchestrator.md', 'pilot-orchestrator-watchdog.md']) {
      writeAgent(agents(repo), name, '0.181.0')
      writeAgent(join(scope.configDir, 'agents'), name, '0.207.0')
    }
    expect(hiddenAgentCopies(scope)).toHaveLength(4)
  })
})

describe('which folders are read', () => {
  it('stops at the repository root', () => {
    const { root, scope } = fixture()
    writeAgent(agents(root), 'pilot.md', '0.181.0')
    writeAgent(join(scope.configDir, 'agents'), 'pilot.md', '0.207.0')
    expect(hiddenAgentCopies(scope)).toEqual([])
  })

  it('outside a repository looks in every parent folder below the home folder, and never in it', () => {
    const { root, scope } = fixture()
    const plain = join(root, 'home', 'plain', 'inner')
    mkdirSync(plain, { recursive: true })
    writeAgent(join(scope.configDir, 'agents'), 'pilot.md', '0.207.0')
    writeAgent(agents(join(root, 'home')), 'pilot.md', '0.181.0')
    const found = () => hiddenAgentCopies({ ...scope, cwd: plain, home: join(root, 'home') })
    expect(found()).toEqual([])
    const parent = writeAgent(agents(join(root, 'home', 'plain')), 'pilot.md', '0.181.0')
    expect(found()).toEqual([expect.stringContaining(`${parent} (v0.181.0) hides`)])
  })

  it('follows a linked start folder to the repository it points into', () => {
    const { root, repo, scope } = fixture()
    const used = writeAgent(agents(repo), 'pilot.md', '0.181.0')
    writeAgent(join(scope.configDir, 'agents'), 'pilot.md', '0.207.0')
    symlinkSync(scope.cwd, join(root, 'short'))
    expect(hiddenAgentCopies({ ...scope, cwd: join(root, 'short') })).toEqual([expect.stringContaining(used)])
  })
})

describe('when nothing is hidden', () => {
  it('says nothing without a profile copy, without a project copy, for equal text, and for a link to it', () => {
    const { repo, scope } = fixture()
    writeAgent(agents(repo), 'pilot.md', '0.181.0')
    expect(hiddenAgentCopies(scope), 'no profile copy').toEqual([])
    writeAgent(join(scope.configDir, 'agents'), 'pilot.md', '0.181.0')
    expect(hiddenAgentCopies(scope), 'equal text').toEqual([])
    const watchdog = writeAgent(join(scope.configDir, 'agents'), 'pilot-watchdog.md', '0.207.0')
    expect(hiddenAgentCopies(scope), 'no project copy').toEqual([])
    symlinkSync(watchdog, join(agents(repo), 'pilot-watchdog.md'))
    expect(hiddenAgentCopies(scope), 'link to the profile copy').toEqual([])
    expect(hiddenAgentCopiesMessage(scope)).toBeNull()
  })
})

describe('where the hidden copy is reported', () => {
  function conflict() {
    const f = fixture()
    writeAgent(agents(f.scope.cwd), 'pilot.md', '0.181.0')
    writeAgent(join(f.scope.configDir, 'agents'), 'pilot.md', '0.207.0')
    const env = sealedPluginCliEnv(f.root, { HOME: join(f.root, 'home'), CLAUDE_CONFIG_DIR: f.scope.configDir, CLAUDE_PROJECT_DIR: f.scope.cwd, WT_ADOPT_REFRESH: 'notice-only' })
    return { ...f, env }
  }
  const run = (f: ReturnType<typeof conflict>, event: string, extra: object = {}): string =>
    privateNodeRun(process.execPath, [HOOK], { input: JSON.stringify({ hook_event_name: event, cwd: f.scope.cwd, ...extra }), env: f.env, encoding: 'utf8' }).stdout

  it('session start says it once, a push does not repeat it', () => {
    const f = conflict()
    expect(run(f, 'SessionStart').split('come from its OWN copies')).toHaveLength(2)
    expect(run(f, 'PostToolUse', { tool_name: 'Bash', tool_input: { command: 'git push' } })).not.toContain('OWN copies')
  })

  it('the installer check run from the project says it and keeps its exit code', () => {
    const f = conflict()
    const check = (cwd: string) => privateNodeRun(process.execPath, [INSTALLER, '--set', 'agents', '--check', '--global'], { cwd, env: f.env, encoding: 'utf8' })
    const here = check(f.scope.cwd)
    const elsewhere = check(f.root)
    expect(here.stdout).toContain('(v0.181.0) hides')
    expect(elsewhere.stdout).not.toContain('hides')
    expect(here.status).toBe(elsewhere.status)
  })
})
