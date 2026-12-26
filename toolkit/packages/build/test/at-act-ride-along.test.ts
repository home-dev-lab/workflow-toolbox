import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { moduleSandbox } from './helpers/module-sandbox.js'

type Spec = { triggers: Record<string, unknown>[], compliance: Record<string, unknown> }
type Trigger = { kind: string, beforeFirstAct: boolean }
type Rule = { name: string, triggers: Trigger[] }
type Input = Record<string, unknown>
type Item = { channel: string, tool: string, command: unknown, path: unknown, input: Input }
const engine = (file: string) => fileURLToPath(new URL(`../../../../plugins/wt-rules-on-demand/${file}`, import.meta.url))
const RULES_DIR = fileURLToPath(new URL('../../../../plugin/rules/', import.meta.url))
const specTexts = new Map<string, string>()
let instant = 1_800_000_000_000
class RuleClock extends Date {
  constructor(value: number | string = instant++) { super(value) }
  static override now() { return instant++ }
}
const sandbox = moduleSandbox({
  'node:fs': { realpathSync: (file: string) => {
    expect(file).toBe(engine(''))
    return file
  } },
  'node:fs/promises': { readFile: async (file: string, encoding: string) => {
    expect(encoding).toBe('utf8')
    if (specTexts.has(file)) return specTexts.get(file)!
    expect(file.startsWith(RULES_DIR)).toBe(true)
    expect(file.endsWith('.spec.json')).toBe(true)
    return readFileSync(file, 'utf8')
  } },
}, { process: { env: {} }, Date: RuleClock, performance: { now: () => instant++ },
  Math: Object.assign(Object.create(Math) as Math, { random: () => 0.25 }) })
const { readSpec, frontmatter } = sandbox.load(engine('scripts/rule-lifecycle-lib.mjs')) as {
  readSpec: (path: string) => Promise<Spec>, frontmatter: (spec: Spec) => string,
}
const { parseRuntimeRule } = sandbox.load(engine('hooks/runtime-rule.js')) as {
  parseRuntimeRule: (name: string, text: string) => Rule,
}
const { triggerMatches } = sandbox.load(engine('hooks/trigger-match.js')) as {
  triggerMatches: (trigger: Trigger, item: Item, onError: (error: unknown) => never) => boolean,
}
type Handler = (host: object, event: Input, next: () => Promise<Input>) => Promise<Input>
const { register, resetForSelftest } = sandbox.load(engine('hooks/hooks.js')) as {
  register: (on: (event: string, handler: Handler) => void, options: { enabled: boolean }) => void,
  resetForSelftest: () => void,
}
const VERIFY = 'wt-verify-by-ground-truth-at-act'
const SEAM = 'wt-seam-review-at-act'
const SUBJECT = 'wt-loaded-subject-at-act'
const REPORT = 'wt-delegate-report-at-act'
const CLAIMS = 'wt-claims-match-code-at-act'
const PLATFORM = 'wt-hosted-platform-at-act'
const SHIPPING = 'wt-shipping-verdict-at-act'
const VERIFY_FAMILY = [VERIFY, SEAM, SUBJECT, REPORT, CLAIMS, PLATFORM, SHIPPING]
const WORKTREE = 'wt-concurrent-sessions-worktree-at-act'
const DELEGATION = ['wt-delegation-ladder-at-act', 'wt-delegation-routing-at-act', 'wt-delegation-addressing-at-act']
const CHANGED = [...VERIFY_FAMILY, WORKTREE, ...DELEGATION, 'wt-proportionate-verification-at-act']
const BEFORE_FIRST_ACT: Record<string, boolean[]> = {
  [VERIFY]: [false], [SEAM]: [true], [SUBJECT]: [false], [REPORT]: [false, false], [CLAIMS]: [false],
  [PLATFORM]: [false], [SHIPPING]: [true, false], [WORKTREE]: [true, true],
  'wt-delegation-ladder-at-act': [true, true, true, true],
  'wt-delegation-routing-at-act': [true, true, true, true],
  'wt-delegation-addressing-at-act': [true, true, true, true],
  'wt-proportionate-verification-at-act': [true, true, true, true, true],
}
const MESSAGE_RULES = readdirSync(RULES_DIR).filter((file) => {
  if (!file.endsWith('-at-act.spec.json')) return false
  const spec = JSON.parse(readFileSync(join(RULES_DIR, file), 'utf8')) as { 'on-demand': Spec }
  return spec['on-demand'].triggers.some((trigger) => trigger.kind === 'tool'
    && typeof trigger.tool === 'string' && new RegExp(trigger.tool).test('SendMessage'))
}).map((file) => file.replace('.spec.json', ''))
const load = async (name: string) => parseRuntimeRule(name, frontmatter(await readSpec(join(RULES_DIR, `${name}.spec.json`))) + 'body\n')
const matching = (rule: Rule, tool: string, input: Input = {}) => rule.triggers.filter((trigger) => triggerMatches(
  trigger, { channel: 'tool', tool, input, command: input.command, path: input.file_path ?? '' },
  (error) => { throw new Error(JSON.stringify(error)) },
))
const refuses = (rule: Rule, tool: string, input: Input = {}) => matching(rule, tool, input).some((trigger) => trigger.beforeFirstAct)

async function deliveryFixture(name = VERIFY, body = 'Read the result.\n') {
  const text = frontmatter(await readSpec(join(RULES_DIR, `${name}.spec.json`))) + body
  resetForSelftest()
  const handlers = new Map<string, Handler>()
  const store = new Map<string, unknown>()
  register((event, handler) => { handlers.set(event, handler) }, { enabled: true })
  const host = {
    env: { get: async (key: string) => key === 'CLAUDE_CONFIG_DIR' ? '/synthetic-config' : undefined },
    fs: {
      list: async (dir: string) => dir === '/synthetic-config/rules-on-demand' ? [{ kind: 'file', name: `${name}.md` }] : [],
      read: async () => text,
      stat: async (path: string) => ({ kind: 'file', size: text.length, realPath: path }),
    },
    ui: { log: async () => {} },
    session: { id: async () => 'synthetic-session', messages: async () => [] },
    store: { get: async (key: string) => store.get(key), set: async (key: string, value: unknown) => { store.set(key, value) } },
  }
  return (event: Input, next: () => Promise<Input>) => handlers.get('tool.call')!(host, { cwd: '/synthetic-project', ...event }, next)
}

it.each([['Bash', VERIFY], ['Agent', REPORT], ['Edit', CLAIMS]])('delivers verify guidance beside the actual %s result without refusing', async (tool, name) => {
  const call = await deliveryFixture(name)
  let executed = false
  const result = await call({ tool, command: 'pnpm test', input: { command: 'pnpm test' } }, async () => {
    executed = true
    return { output: 'original result', context: ['prior context'] }
  })
  expect(executed, `${tool} must execute before guidance is delivered`).toBe(true)
  expect(result.deny).toBeUndefined()
  expect(result.output).toBe('original result')
  expect(result.context).toEqual(['prior context', expect.stringContaining('Read the result.')])
})

const GATES = [
  'pnpm test', 'tsc --noEmit', 'eslint .', 'node --test x.test.mjs',
  'vitest run', 'jest', 'pytest', 'bun test', 'make test', 'mypy src', 'ruff check .', 'go test ./...',
  'cargo test', 'cargo clippy', 'pnpm build', 'npm run check', 'git merge topic',
]
it.each(GATES)('verify rides alongside Bash %s', async (command) => {
  const rule = await load(VERIFY)
  expect(matching(rule, 'Bash', { command }).length, command).toBeGreaterThan(0)
  expect(refuses(rule, 'Bash', { command }), command).toBe(false)
  expect(matching(rule, 'Bash', { command: 'git diff --check' })).toEqual([])
  expect(matching(rule, 'Bash', { command: 'ps aux' })).toEqual([])
  for (const trigger of rule.triggers.filter((entry) => entry.kind === 'bash')) expect(trigger.beforeFirstAct).toBe(false)
})

const SUBJECT_ACTS = ['curl http://localhost:5174/x', 'ps aux > processes.log', 'curl -s http://127.0.0.1:5174/', 'node plugin/bin/wt-observe.mjs start']
it.each(SUBJECT_ACTS)('the loaded-subject guidance rides alongside Bash %s', async (command) => {
  const rule = await load(SUBJECT)
  expect(matching(rule, 'Bash', { command }).length, command).toBeGreaterThan(0)
  expect(refuses(rule, 'Bash', { command }), command).toBe(false)
  for (const read of ['ps aux', 'pnpm test']) expect(matching(rule, 'Bash', { command: read }), read).toEqual([])
})

// Acts that are hard to undo are refused once, so their text is read before them.
const REFUSED_ACTS: Array<[string, string]> = [
  [SEAM, 'git merge topic'], [SEAM, 'gh pr merge 12 --squash'], [SEAM, 'glab mr merge 3'],
  [SHIPPING, 'gh pr merge 12 --squash'], [SHIPPING, 'pnpm publish'], [SHIPPING, 'npm --prefix toolkit publish'],
  [SHIPPING, 'gh release create v1.0.0'], [SHIPPING, 'npx changeset publish'],
]
it.each(REFUSED_ACTS)('%s refuses %s once', async (name, command) => {
  expect(refuses(await load(name), 'Bash', { command }), command).toBe(true)
})

// Hosted-platform and shipping acts, matched through the engine's own read-only masking.
const PLATFORM_ACTS: Array<[string, string]> = [
  [PLATFORM, 'gh run view 19 --json jobs'], [PLATFORM, 'gh pr status'], [PLATFORM, 'glab ci status'],
  [PLATFORM, 'cd toolkit && gh workflow run cross-os.yml'], [SHIPPING, 'git push origin card/x'],
]
const PLATFORM_MENTIONS = ['grep "gh run view" notes.md', 'echo git push origin main', 'git log --grep push', 'gh pr checkout 12', 'gh issue close 1']
it.each(PLATFORM_ACTS)('%s rides alongside the platform or shipping act %s', async (name, command) => {
  const rule = await load(name)
  expect(matching(rule, 'Bash', { command }).length, command).toBeGreaterThan(0)
  expect(refuses(rule, 'Bash', { command }), command).toBe(false)
})
it.each(PLATFORM_MENTIONS)('verify stays silent on the mention or near miss %s', async (command) => {
  for (const name of [PLATFORM, SHIPPING, SEAM]) expect(matching(await load(name), 'Bash', { command }), `${name}: ${command}`).toEqual([])
})

it('verify guidance rides alongside spawns, briefs and source edits, one file each', async () => {
  const [claims, report] = await Promise.all([load(CLAIMS), load(REPORT)])
  for (const tool of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit']) {
    expect(matching(claims, tool, { file_path: 'src/example.ts' }).length, tool).toBeGreaterThan(0)
    expect(refuses(claims, tool, { file_path: 'src/example.ts' }), tool).toBe(false)
  }
  expect(matching(claims, 'Read', { file_path: 'src/example.ts' })).toEqual([])
  expect(matching(report, 'Agent', { prompt: 'Inspect source' }).length).toBeGreaterThan(0)
  expect(refuses(report, 'Agent', { prompt: 'Inspect source' })).toBe(false)
  expect(matching(report, 'Write', { file_path: '.lane/brief.md' }).length).toBeGreaterThan(0)
  expect(matching(report, 'Write', { file_path: 'src/example.ts' })).toEqual([])
})

const NAMED = [
  'alice', 'team[workers]', 'mainline', 'Main', 'main-2', 'team-leader', 'parent',
  'a', 'a0123456789abcde', 'a0123456789abcdef0', 'a0123456789abcdeF',
  'worker-a0123456789abcdef', 'a0123456789abcdef-worker', 'a0123456789abcdef [worker]',
]
it.each(MESSAGE_RULES)('every SendMessage at-act rule excludes only exact raw ids: %s', async (name) => {
  const rule = await load(name)
  for (const to of ['a0123456789abcdef', 'a0000000000000000', 'affffffffffffffff']) {
    expect(matching(rule, 'SendMessage', { to, message: 'progress' }), `${name}: ${to}`).toEqual([])
  }
  for (const to of NAMED) {
    expect(matching(rule, 'SendMessage', { to, message: 'progress' }).length, `${name}: ${to}`).toBeGreaterThan(0)
  }
  for (const to of ['main', 'team-lead', 'main [worker]', 'team-lead  [worker]']) {
    expect(matching(rule, 'SendMessage', { to }), `${name}: ${to}`).toEqual([])
  }
})

it.each(DELEGATION)('delegation retains named recipients and excludes exact raw ids: %s', async (name) => {
  const rule = await load(name)
  for (const tool of ['Agent', 'Workflow']) expect(refuses(rule, tool), `${name}: ${tool}`).toBe(true)
  for (const to of NAMED) {
    expect(refuses(rule, 'SendMessage', { to, message: 'progress' }), `${name}: ${to}`).toBe(true)
  }
  for (const to of ['main', 'team-lead', 'main [worker]', 'team-lead  [worker]']) {
    expect(matching(rule, 'SendMessage', { to }), `${name}: ${to}`).toEqual([])
  }
  for (const to of ['a0123456789abcdef', 'a0000000000000000', 'affffffffffffffff']) {
    expect(matching(rule, 'SendMessage', { message: 'progress', to }), `${name}: ${to}`).toEqual([])
  }
})

const GOVERNED = [
  'git worktree add ../x', 'git worktree remove ../x', 'git worktree move ../x ../y',
  'git reset --hard HEAD', 'git rebase main', 'git merge topic', 'git pull', 'gh pr merge 123',
  'git -c color.ui=false worktree add ../x', String.raw`git -C C:\x worktree add ../x`,
]
it.each(['git worktree "add" ../x', "git worktree 'remove' x", String.raw`git worktree \move a b`])(
  'worktree mutations retain quoted and escaped subcommands: %s', async (command) => {
    const rule = await load(WORKTREE)
    expect(refuses(rule, 'Bash', { command }), command).toBe(true)
  },
)

it.each(['git worktree list', 'git worktree prune', 'git worktree "list"', "git worktree 'prune'", 'git worktree list --porcelain', String.raw`git -C C:\x worktree list`])(
  'worktree reads do not trigger isolation: %s', async (command) => {
    const rule = await load(WORKTREE)
    for (const act of GOVERNED) expect(refuses(rule, 'Bash', { command: act }), act).toBe(true)
    expect(refuses(rule, 'Agent')).toBe(true)
    expect(matching(rule, 'Bash', { command }), command).toEqual([])
    for (const unrelated of ['git worktree addendum', 'git worktree add-extra', 'git WORKTREE add ../x', 'git merge-base main HEAD']) {
      expect(matching(rule, 'Bash', { command: unrelated }), unrelated).toEqual([])
    }
  },
)

function classify(rules: Rule[], tool: string, input: Input = {}) {
  const result: { refuses: string[], rides: string[] } = { refuses: [], rides: [] }
  for (const rule of rules) {
    const selected = matching(rule, tool, input)
    if (selected.some((trigger) => trigger.beforeFirstAct)) result.refuses.push(rule.name)
    else if (selected.length) result.rides.push(rule.name)
  }
  return result
}

it('classifies refusing and riding rules across the shipped family', async () => {
  const names = readdirSync(RULES_DIR).filter((name) => name.endsWith('-at-act.spec.json')).sort()
  const rules = await Promise.all(names.map((name) => load(name.replace('.spec.json', ''))))
  for (const command of GATES.filter((command) => command !== 'git merge topic')) {
    expect(classify(rules, 'Bash', { command }), command).toEqual({ refuses: [], rides: [VERIFY] })
  }
  expect(classify(rules, 'Bash', { command: 'git merge topic' })).toEqual({ refuses: [WORKTREE, SEAM], rides: [VERIFY] })
  for (const command of ['git worktree list', 'git worktree prune']) {
    expect(classify(rules, 'Bash', { command }), command).toEqual({ refuses: [], rides: [] })
  }
  for (const command of GOVERNED.slice(0, 5)) {
    expect(classify(rules, 'Bash', { command }), command).toEqual({ refuses: [WORKTREE], rides: [] })
  }
  expect(classify(rules, 'SendMessage', { to: 'a0123456789abcdef' })).toEqual({ refuses: [], rides: [] })
  const spawn = classify(rules, 'Agent')
  expect(spawn.rides).toEqual([REPORT])
  expect(spawn.refuses).toEqual(expect.arrayContaining([WORKTREE, ...DELEGATION]))
  expect(classify(rules, 'Workflow').refuses).toEqual(expect.arrayContaining(DELEGATION))
  const edited = classify(rules, 'Edit', { file_path: 'src/example.ts' })
  expect(edited.rides).toEqual([CLAIMS, SDLC])
  expect(edited.refuses.filter((name) => VERIFY_FAMILY.includes(name))).toEqual([])
  expect(classify(rules, 'SendMessage', { to: 'alice' }).refuses).toEqual(expect.arrayContaining(DELEGATION))
})

it.each(CHANGED)('keeps the revised contract through CRLF JSON and frontmatter: %s', async (name) => {
  const path = `/fixture/${name}.spec.json`
  specTexts.set(path, readFileSync(join(RULES_DIR, `${name}.spec.json`), 'utf8').replace(/\r?\n/g, '\r\n'))
  try {
    const spec = await readSpec(path)
    expect(spec.triggers.map((trigger) => trigger['before-first-act'])).toEqual(BEFORE_FIRST_ACT[name])
    const rule = parseRuntimeRule(name, frontmatter(spec).replace(/\n/g, '\r\n') + 'body\r\n')
    expect(rule.triggers.map((trigger) => trigger.beforeFirstAct)).toEqual(spec.triggers.map((trigger) => trigger['before-first-act']))
    if (VERIFY_FAMILY.includes(name)) expect(refuses(rule, 'Bash', { command: 'pnpm test' })).toBe(false)
    else if (name === WORKTREE) expect(matching(rule, 'Bash', { command: 'git worktree list' })).toEqual([])
    else expect(matching(rule, 'SendMessage', { to: 'a0123456789abcdef' })).toEqual([])
  } finally { specTexts.delete(path) }
})

const SDLC = 'wt-sdlc-at-act'
const SDLC_MOVED = ['## Revise only blocking critic findings', '## Proportionality']
const SDLC_EDITS: Array<[string, Input]> = [
  ['Write', { file_path: 'src/example.ts' }], ['Edit', { file_path: 'src/example.ts' }],
  ['MultiEdit', { file_path: 'src/example.ts' }], ['NotebookEdit', { notebook_path: 'notes.ipynb' }],
]
it.each(SDLC_EDITS)('wt-sdlc rides beside %s without refusing it', async (tool, input) => {
  const rule = await load(SDLC)
  expect(matching(rule, tool, input).length, tool).toBeGreaterThan(0)
  expect(refuses(rule, tool, input), tool).toBe(false)
  expect(refuses(rule, tool, { file_path: '.lane/review-1.md' }), `${tool} on a review file`).toBe(tool !== 'NotebookEdit')
})
const SDLC_ACTS: Array<[string, Input]> = [
  ['Agent', { prompt: 'Review the diff' }], ['Task', { prompt: 'Review the diff' }], ['Workflow', {}],
  ['Skill', { skill: 'workflow-toolbox:second-opinion' }], ['Skill', { skill: 'workflow-toolbox:independent-analysis' }],
]
it.each(SDLC_ACTS)('serves the moved wt-sdlc review sections before %s runs, through the real hook', async (tool, input) => {
  const call = await deliveryFixture(SDLC, readFileSync(join(RULES_DIR, `${SDLC}.md`), 'utf8'))
  let executed = false
  const result = await call({ tool, input, command: input.command }, async () => {
    executed = true
    return { output: 'original result' }
  })
  expect(executed, `${tool} must wait until the rule is read`).toBe(false)
  for (const heading of SDLC_MOVED) expect(String(result.deny), `${tool}: ${heading}`).toContain(heading)
})

it('does not serve wt-sdlc on reads, read-only commands or unrelated skills', async () => {
  const rule = await load(SDLC)
  expect(matching(rule, 'Read', { file_path: 'src/example.ts' })).toEqual([])
  expect(matching(rule, 'Bash', { command: 'ls src' })).toEqual([])
  expect(matching(rule, 'Skill', { skill: 'workflow-toolbox:changelog' })).toEqual([])
})
