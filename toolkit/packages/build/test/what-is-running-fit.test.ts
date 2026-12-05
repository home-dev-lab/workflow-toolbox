import { expect, it } from 'vitest'
// @ts-expect-error Host-loaded JavaScript module.
import * as hooks from '../../../../plugin/hooks/hooks.js'
// @ts-expect-error Independent JavaScript layout fixture.
import { layout as rows } from './fixtures/what-is-running/viewport-model.mjs'

type Tree = { name?: string; type?: string; children?: Array<Tree | string>; props: { children?: Array<Tree | string>; [key: string]: unknown } }
type Entry = { kind: 'fixed' | 'session'; node: Tree | string; names?: string[] }
const component = (name: string) => (props: Tree['props'] = {}): Tree => ({ name, props })
const ui = { Box: component('Box'), Text: component('Text'), Button: component('Button'), Link: component('Link') }
const hostComponent = (type: string) => (props: Tree['props'] = {}): Tree => {
  const { children = [], ...elementProps } = props
  return { type, props: elementProps, children }
}
const hostUi = { Box: hostComponent('Box'), Text: hostComponent('Text'), Button: hostComponent('Button'), Link: hostComponent('Link') }
const text = (value: string) => ui.Text({ children: [value] })
const noop = () => undefined
const now = Date.parse('2026-09-12T12:30:00Z')
const names = Array.from({ length: 13 }, (_, i) => `witness-${String(i + 1).padStart(2, '0')}`)

function fixture() {
  return {
    discovery: 'available', collectedAt: '2026-09-12T12:30:00Z', rows: [],
    detailLimits: ['Idle worktrees not inspected: 3000 of 3013'],
    sessions: names.map((name) => ({ id: `session:${name}`, project: 'project', cards: [], actors: [{
      id: `actor:${name}`, kind: 'external', label: 'Running in worktree', title: name,
      worktree: `/x/worktrees/${name}`, outcome: 'running',
    }] })), services: { count: 0 }, helpers: { count: 0 },
  }
}

function render(bodyRows?: number, snapshot = fixture(), allProjects = false) {
  return hooks.renderPane(ui, snapshot, new Set(), new Map(), 'project', allProjects, {
    bodyColumns: 40, bodyRows, now, toggle: noop, select: noop, closeView: noop, switchScope: noop, close: noop,
  }) as Tree
}

function namedInViewport(tree: Tree, names: string[], bodyRows: number, columns = 40): boolean {
  return ['glyph', 'word'].every(mode => {
    const visible = rows(tree, columns, mode).slice(0, bodyRows).join('')
    return names.every(name => visible.includes(name))
  })
}

function plain(tree: Tree | string): string {
  if (typeof tree === 'string') return tree
  return (tree.props.children || []).map(plain).join('')
}

// The window part: every child before the first session that follows the cut marker.
function windowPart<T extends Tree | Entry>(items: T[], isSession: (item: T) => boolean, text: (item: T) => string): T[] {
  const marker = items.findIndex(item => text(item).includes('more not shown:'))
  if (marker < 0) return items
  const firstCut = items.findIndex((item, index) => index > marker && isSession(item))
  return firstCut < 0 ? items : items.slice(0, firstCut)
}
const isSessionChild = (child: Tree | string) => typeof child !== 'string' && String(child.props.key || '').startsWith('session:')
const shownChildren = (tree: Tree) => windowPart(tree.props.children!.filter((c): c is Tree => typeof c !== 'string'), isSessionChild, plain)
const shownEntries = (entries: Entry[]) => windowPart(entries, entry => entry.kind === 'session', entry => plain(entry.node))

function entriesText(entries: Entry[]) {
  return entries.map(entry => plain(entry.node)).join(' ')
}

function session(name: string, height = 2): Entry {
  return { kind: 'session', names: [name], node: ui.Box({ flexDirection: 'column', children: Array.from({ length: height }, () => text(name)) }) }
}

function fit(entries: Entry[], bodyRows: number, columns = 40): Entry[] {
  expect(hooks.fitPaneEntries, 'height fitter is exported').toBeTypeOf('function')
  return hooks.fitPaneEntries(entries, bodyRows, columns, (label: string) => text(label))
}

function header(sessionData: Record<string, unknown>, bounded: boolean): Tree[] {
  expect(hooks.compactSessionHeader, 'compact header is exported').toBeTypeOf('function')
  return hooks.compactSessionHeader({ ...ui, fixedText: (props: Tree['props'], label: string) => ui.Box({ children: [ui.Text({ ...props, children: [label] })] }) }, { id: 'session:header', ...sessionData }, 40, bounded)
}

it('L24 names all thirteen worktrees within the first 22 rows, including every cut session', () => {
  const tree = render(22)
  const visible = rows(tree).slice(0, 22).join('')
  expect(visible, 'the cut marker sits inside the window rows').toContain('more not shown:')
  for (const name of names) expect(visible, `${name} must be visible or named in the cut marker`).toContain(name)
  const marker = tree.props.children!.map(plain).find(line => line.includes('more not shown:'))?.match(/^(\d+) more not shown:/)
  expect(marker, 'short window must report its cut').toBeTruthy()
  const kept = shownChildren(tree).filter(isSessionChild).length
  expect(Number(marker![1]) + kept).toBe(13)
  expect(shownChildren(tree).flatMap(child => rows(child)).length).toBeLessThanOrEqual(22)
  expect(tree.props.children!.filter(isSessionChild), 'cut sessions stay below the window, reachable by scrolling').toHaveLength(13)
})

type Hook = (...args: unknown[]) => unknown
async function hostRender(props: Record<string, unknown>) {
  const registered: Array<{ event: string; matcher?: Record<string, string>; hook: Hook }> = []
  const $ = {
    env: { get: async () => undefined },
    process: { run: async () => ({ exitCode: 0, stdout: JSON.stringify(fixture()), stderr: '' }) },
    command: { register: async () => undefined }, clock: { every: () => ({ cancel: noop }) },
    ui: { resolve: async () => ui, open: async () => undefined, close: async () => undefined, invalidate: noop, log: async () => undefined },
  }
  hooks.register((event: string, matcher: Record<string, string> | Hook, hook?: Hook) => {
    registered.push({ event, ...(hook ? { matcher: matcher as Record<string, string> } : {}), hook: hook || matcher as Hook })
  }, {})
  const find = (event: string, componentName?: string) => registered.find(item => item.event === event && (!componentName || item.matcher?.component === componentName))!.hook
  await find('session.start')($, { cwd: '/x/project' }, async () => ({}))
  await find('command.run')($, { command: 'wir' }, async () => ({}))
  return await find('ui.render', 'Pane')($, { component: 'Pane', requestId: 'wt-what-is-running', props }, async () => ({})) as Tree
}

it('L24-host passes scroll.bodyRows through the registered Pane hook', async () => {
  const tree = await hostRender({ bodyColumns: 40, scroll: { offset: 0, bodyRows: 22 } })
  expect(plain(tree)).toContain('more not shown:')
  for (const name of names) expect(rows(tree).slice(0, 22).join('')).toContain(name)
})

it('ignores a direct bodyRows prop without the host scroll contract', async () => {
  expect(plain(await hostRender({ bodyColumns: 40, bodyRows: 22 }))).not.toContain('more not shown:')
})

it.each([undefined, 0, -1, NaN, Infinity])('keeps unbounded entries unchanged for %s', (bodyRows) => {
  const entries = [session('first'), { kind: 'fixed' as const, node: text('fixed') }]
  expect(fit(entries, bodyRows as number)).toBe(entries)
})

it('keeps all fixed entries and only whole sessions, with the marker before trailing fixed lines', () => {
  const first = { kind: 'fixed' as const, node: text('suite') }
  const last = { kind: 'fixed' as const, node: text('degraded') }
  const entries = fit([first, session('one', 2), session('two', 3), last], 5)
  expect(entries).toContain(first)
  expect(entries).toContain(last)
  expect(shownEntries(entries).filter(entry => entry.kind === 'session').map(entry => entry.names)).toEqual([['one']])
  expect(entriesText(shownEntries(entries))).toBe('suite oneone 1 more not shown: two degraded')
  expect(entries.at(-1)!.names).toEqual(['two'])
  // Read the window straight from the rows, independently of the windowPart helper.
  expect(entries.flatMap(entry => rows(entry.node)).slice(0, 5).join(' ')).toBe('suite one one 1 more not shown: two degraded')
})

it('counts the marker wrap and drops one more whole session to make room', () => {
  const entries = [session('one', 2), session('two', 2), session('long-worktree-three', 3)]
  const fitted = fit(entries, 5, 20)
  expect(shownEntries(fitted).filter(entry => entry.kind === 'session').map(entry => entry.names)).toEqual([['one']])
  expect(entriesText(fitted)).toContain('2 more not shown: two, long-worktree-three')
  expect(shownEntries(fitted).flatMap(entry => rows(entry.node, 20))).toHaveLength(5)
})

it('R4a names every cut session in the viewport when fixed entries exhaust the window', () => {
  const fixed = { kind: 'fixed' as const, node: text('always present') }
  const fitted = fit([fixed, session('one'), session('two')], 1)
  expect(namedInViewport(ui.Box({ children: fitted.map(entry => entry.node) }), ['one', 'two'], 1)).toBe(true)
  expect(fitted[1]).toBe(fixed)
  expect(shownEntries(fitted).filter(entry => entry.kind === 'session')).toHaveLength(0)
  expect(entriesText(fitted)).toContain('2 more not shown: one, two')
})

it('names every worktree of a cut session without losing duplicate worktree names', () => {
  const entry = { ...session('unused'), names: ['one', 'two', 'one'] }
  expect(entriesText(shownEntries(fit([entry], 1)))).toBe('3 more not shown: one, two, one')
})

it.each([
  [{ project: 'project' }, 'Session · project'],
  [{ project: 'project', name: 'Task' }, 'Session · project · Task'],
  [{ project: 'project', name: 'PROJECT' }, 'Session · project'],
  [{ project: 'project', name: 'PROJECT', sessionId: 'abcdefgh-more' }, 'Session · project · abcdefgh'],
  [{ name: 'Task' }, 'Session · Task'],
  [{}, 'Session'],
])('preserves session label rules for %j', (data, label) => {
  const unbounded = header(data, false)
  expect(unbounded.flatMap(node => rows(node))).toEqual(['', '═'.repeat(28), label])
  expect(rows(ui.Box({ children: header(data, true) }))).toEqual([`═ ${label}`])
})

it('wraps the complete bounded session header without a rule line or ellipsis', () => {
  const nodes = header({ project: 'project', name: 'a'.repeat(100) }, true)
  expect(nodes.flatMap(node => rows(node))).toHaveLength(4)
  expect(nodes.map(plain).join('')).toBe(`═ Session · project · ${'a'.repeat(100)}`)
})

function reviewFixture(names: string[], project = 'project') {
  return {
    discovery: 'available', rows: [], collectedAt: '2026-09-12T12:30:00Z',
    sessions: names.map((name, index) => ({ id: `session:${index}`, project, name,
      cards: [] as Array<{ id: string; title: string; cardUrl: string; actors: never[] }>,
      actors: [{ id: `actor:${index}`, kind: 'external', label: 'Lane', activity: '',
        worktree: `/synthetic/worktrees/${name}`, title: name, outcome: 'running' }],
    })), services: { count: 0 }, helpers: { count: 0 },
  }
}

function reviewRender(snapshot: ReturnType<typeof reviewFixture>, bodyRows: number, expanded = new Set<string>(), components: object = ui, bodyColumns = 40, extra: object = {}) {
  return hooks.renderPane(components, snapshot, expanded, new Map(), snapshot.sessions[0]!.project, false, {
    ...extra, bodyColumns, bodyRows, now, toggle: noop, select: noop, closeView: noop, switchScope: noop, close: noop,
  }) as Tree
}

function hostElements(tree: Tree | string): Tree[] {
  if (typeof tree === 'string') return []
  return [tree, ...(tree.children || []).flatMap(hostElements)]
}

it('models host factories with own children and keys retained in props', () => {
  const label = hostUi.Text({ key: 'label', children: ['host text'] })
  expect(label).toEqual({ type: 'Text', props: { key: 'label' }, children: ['host text'] })
  expect(hostUi.Box({ key: 'root', children: [label] })).toEqual({ type: 'Box', props: { key: 'root' }, children: [label] })
})

it('fits a bounded host-shaped pane without adding props.children anywhere', () => {
  const tree = reviewRender(reviewFixture(names), 22, new Set(), hostUi)
  expect(tree.type).toBe('Box')
  expect(hostElements(tree).length).toBeGreaterThan(1)
  for (const element of hostElements(tree)) {
    expect(Object.hasOwn(element.props, 'children'), 'host elements must never have props.children').toBe(false)
  }
  expect(tree.children!.filter(isSessionChild), 'cut sessions remain scrollable in the host child slot').toHaveLength(names.length)
})

it.each(['glyph', 'word'])('names every live session and the cut marker in the host-shaped %s viewport', (mode) => {
  const tree = reviewRender(reviewFixture(names), 22, new Set(), hostUi)
  const visible = rows(tree, 40, mode).slice(0, 22).join('')
  expect(visible, 'the host-shaped viewport must contain the cut marker').toContain('more not shown:')
  for (const name of names) expect(visible, `${name} must be named inside the host-shaped viewport`).toContain(name)
})

function taskFixture(project = 'project') {
  const snapshot = reviewFixture(['one', 'two'], project)
  for (const session of snapshot.sessions) {
    session.name = 'Task'
    session.actors[0]!.label = 'Running in worktree'
  }
  return snapshot
}

function titleFixture(title: string) {
  const snapshot = taskFixture()
  snapshot.sessions[0]!.actors[0]!.title = title
  snapshot.sessions[0]!.actors[0]!.worktree = `/synthetic/worktrees/${title}`
  return snapshot
}

it.each([9, 12])('names the later session after 39 two-cell title glyphs in %s rows', (height) => {
  expect(namedInViewport(reviewRender(titleFixture('界'.repeat(39)), height), ['two'], height)).toBe(true)
})

it('names the later session after an ASCII title whose words strand line-end cells', () => {
  const title = ['a'.repeat(24), 'b'.repeat(24), 'c'.repeat(24)].join(' ')
  expect(rows(text(title), 39, 'word')).toHaveLength(3)
  expect(namedInViewport(reviewRender(titleFixture(title), 9), ['two'], 9)).toBe(true)
})

it('terminates and names the later session when a two-cell glyph has only one column', () => {
  const fixed = { kind: 'fixed' as const, node: ui.Box({ paddingLeft: 39, children: [text('界界')] }) }
  const fitted = fit([fixed, session('two', 1)], 2)
  expect(namedInViewport(ui.Box({ children: fitted.map(entry => entry.node) }), ['two'], 2)).toBe(true)
  for (const mode of ['glyph', 'word']) expect(rows(text('界界'), 1, mode)).toEqual(['界', '界'])
})

it('keeps a VS16 pictograph together at the end of a title line', () => {
  const title = `${'a'.repeat(38)}©\ufe0f${'b'.repeat(38)}`
  for (const mode of ['glyph', 'word']) expect(rows(text(title), 39, mode)).toHaveLength(3)
  expect(namedInViewport(reviewRender(titleFixture(title), 9), ['two'], 9)).toBe(true)
})

it.each([8, 9, 11, 12])('names the later session after emoji keycaps in %s rows', (height) => {
  const title = '1️⃣'.repeat(39)
  for (const mode of ['glyph', 'word']) expect(rows(text(title), 39, mode)).toHaveLength(3)
  expect(namedInViewport(reviewRender(titleFixture(title), height), ['two'], height)).toBe(true)
})

it.each(['🇫🇷', '👩‍👩‍👧‍👦', '👍🏽', '1\u20e3', 'a\ufe0f'])(
  'keeps the emoji sequence %s intact near a line end and names the later session', (cluster) => {
    const title = `${'a'.repeat(38)}${cluster}${'b'.repeat(38)}`
    for (const mode of ['glyph', 'word']) {
      expect(rows(text(`a${cluster}`), 2, mode)).toEqual(['a', cluster])
      expect(rows(text(title), 39, mode)).toHaveLength(3)
    }
    expect(namedInViewport(reviewRender(titleFixture(title), 9), ['two'], 9)).toBe(true)
  },
)

it.each(['a\u200d', '©', '\u{1f1e6}', '\u{1f3fb}'])('budgets at least two cells for estimator cluster %s', (cluster) => {
  expect(hooks.paneTextRows(`${cluster}a`, 2)).toBe(2)
})

it('models word breaks independently from glyph breaks and fills long words from the current row', () => {
  expect(rows(text('aaaaaa bbbbbb cccccc'), 10, 'word')).toEqual(['aaaaaa', 'bbbbbb', 'cccccc'])
  expect(rows(text('ab cdefghijk'), 5, 'word')).toEqual(['ab cd', 'efghi', 'jk'])
  expect(rows(text('a界'), 2, 'glyph')).toEqual(['a', '界'])
  expect(rows(text('a©\ufe0f'), 2, 'glyph')).toEqual(['a', '©\ufe0f'])
})

it.each(['ᄀ', '〈', '界', '한', '豈', '︐', '︰', 'Ａ', '￠', '𖿠', '𛀀', '𠀀', '😀', '©\ufe0f'])(
  'models the independent two-cell width of %s', (glyph) => {
    for (const mode of ['glyph', 'word']) expect(rows(text(`a${glyph}`), 2, mode)).toEqual(['a', glyph])
  },
)

it.each(['e\u0301', 'a\u200d', '〿', '©'])('models narrow text and zero-cell marks/formats in %s', (value) => {
  for (const mode of ['glyph', 'word']) expect(rows(text(`a${value}`), 2, mode)).toEqual([`a${value}`])
})

it('counts explicit empty lines and keeps every name after whitespace-heavy fixed text', () => {
  const fixed = { kind: 'fixed' as const, node: text('a\n\n b   c ') }
  const fitted = fit([fixed, session('two', 1)], 3)
  for (const mode of ['glyph', 'word']) expect(rows(fixed.node, 40, mode)).toHaveLength(3)
  expect(namedInViewport(ui.Box({ children: fitted.map(entry => entry.node) }), ['two'], 3)).toBe(true)
})

it('R1 names a long live worktree at 40 columns with ample rows', () => {
  const name = 'worktree-with-a-long-and-unique-discovery-name'
  expect(namedInViewport(reviewRender(reviewFixture([name]), 200), [name], 200)).toBe(true)
})

it('R2 counts the native card link before deciding which sessions fit in twelve rows', () => {
  const snapshot = taskFixture()
  snapshot.sessions[0]!.cards.push({ id: 'synthetic-card', title: 'A card', cardUrl: 'https://example.test/cards/synthetic', actors: [] })
  expect(namedInViewport(reviewRender(snapshot, 12), ['one', 'two'], 12)).toBe(true)
})

it('counts a childless Link label at the exact two-row boundary', () => {
  const fixed: Entry = { kind: 'fixed', node: ui.Link({ label: 'l'.repeat(41) }) }
  const entries = [fixed, session('two', 1)]
  for (const mode of ['glyph', 'word']) expect(rows(fixed.node, 40, mode)).toHaveLength(2)
  expect(fit(entries, 3)).toBe(entries)
  const fitted = fit(entries, 2)
  expect(fitted, 'a two-row Link label must force a cut in a two-row window').not.toBe(entries)
  expect(plain(fitted[0]!.node)).toBe('1 more not shown: two')
  for (const mode of ['glyph', 'word']) {
    expect(entries.flatMap(entry => rows(entry.node, 40, mode)).slice(0, 3).join('')).toContain('two')
    expect(fitted.flatMap(entry => rows(entry.node, 40, mode)).slice(0, 2).join('')).toContain('two')
  }
})

it('counts bare string rows by whole two-cell glyphs at an odd width', () => {
  const fixed: Entry = { kind: 'fixed', node: '界'.repeat(39) }
  const entries = [fixed, session('two', 1)]
  for (const mode of ['glyph', 'word']) expect(rows(fixed.node, 39, mode)).toHaveLength(3)
  expect(fit(entries, 4, 39)).toBe(entries)
  const fitted = fit(entries, 3, 39)
  expect(fitted, 'a three-row bare string must force a cut in a three-row window').not.toBe(entries)
  expect(plain(fitted[0]!.node)).toBe('1 more not shown: two')
  for (const mode of ['glyph', 'word']) {
    expect(entries.flatMap(entry => rows(entry.node, 39, mode)).slice(0, 4).join('')).toContain('two')
    expect(fitted.flatMap(entry => rows(entry.node, 39, mode)).slice(0, 3).join('')).toContain('two')
  }
})

it('R3 packs whole header items for a 28-character project in eleven rows', () => {
  expect(namedInViewport(reviewRender(taskFixture('p'.repeat(28)), 11), ['one', 'two'], 11)).toBe(true)
})

it.each(['columnGap', 'gap'])('packs three whole 26-cell items with %s before placing the marker', (gap) => {
  const fixed = { kind: 'fixed' as const, node: ui.Box({ flexDirection: 'row', [gap]: 1,
    children: Array.from({ length: 3 }, () => ui.Box({ width: 26, height: 1, children: [text('fixed')] })),
  }) }
  const fitted = fit([fixed, session('one'), session('two')], 5)
  expect(namedInViewport(ui.Box({ children: fitted.map(entry => entry.node) }), ['one', 'two'], 5)).toBe(true)
  expect(shownEntries(fitted).filter(entry => entry.kind === 'session')).toHaveLength(0)
})

it('R4b names cut and opened sessions before oversized pinned activity in twelve rows', () => {
  const names = ['opened-first', 'hidden-middle', 'opened-last']
  const snapshot = reviewFixture(names)
  snapshot.sessions[0]!.actors[0]!.activity = 'evidence '.repeat(200)
  const tree = reviewRender(snapshot, 12, new Set(['actor:0', 'actor:2']))
  expect(namedInViewport(tree, names, 12)).toBe(true)
  expect(tree.props.children!.filter(isSessionChild)).toHaveLength(3)
  expect(plain(tree)).toContain('evidence '.repeat(200).trim())
})

it('names every opened session first when no session can be cut', () => {
  const names = ['opened-first', 'opened-middle', 'opened-last']
  const snapshot = reviewFixture(names)
  snapshot.sessions[0]!.actors[0]!.activity = 'evidence '.repeat(200)
  const tree = reviewRender(snapshot, 12, new Set(['actor:0', 'actor:1', 'actor:2']))
  expect(namedInViewport(tree, names, 12)).toBe(true)
  expect(plain(tree.props.children![0]!)).toBe(`3 more not shown: ${names.join(', ')}`)
  expect(tree.props.children!.filter(isSessionChild)).toHaveLength(3)
  expect(plain(tree)).toContain('evidence '.repeat(200).trim())
})

it('names every cut worktree when the window exactly holds the first marker', () => {
  const names = Array.from({ length: 5 }, (_, index) => `worktree-${index}-abcdefghijklmnop`)
  const fixed = { kind: 'fixed' as const, node: ui.Box({ height: 20, children: [text('fixed')] }) }
  const marker = `${names.length} more not shown: ${names.join(', ')}`
  const bodyRows = hooks.paneTextRows(marker, 40)
  expect(bodyRows).toBe(6)
  expect(rows(text(marker), 40, 'word')).toHaveLength(6)
  const fitted = fit([fixed, ...names.map(name => session(name))], bodyRows)
  const tree = ui.Box({ children: fitted.map(entry => entry.node) })
  expect(rows(fitted[0]!.node)).toHaveLength(5)
  expect(namedInViewport(tree, names, bodyRows)).toBe(true)
  expect(fitted[1]).toBe(fixed)
})

it('renders all thirteen complete sessions in a 200-row window without a marker', () => {
  const tree = render(200)
  expect(plain(tree)).not.toContain('more not shown:')
  for (const name of names) expect(plain(tree)).toContain(name)
  expect(tree.props.children!.filter(child => typeof child !== 'string' && String(child.props.key || '').startsWith('session:'))).toHaveLength(13)
})

it('never leaks a scoped-out session into the cut marker', () => {
  const snapshot = fixture()
  snapshot.sessions[12]!.project = 'elsewhere'
  const output = plain(render(12, snapshot))
  expect(output).toContain('more not shown:')
  expect(output).not.toContain('witness-13')
  expect(output).toContain('1 item hidden')
})

it('falls back to the actor label and then session label for entries without worktrees', () => {
  const snapshot = fixture()
  snapshot.sessions = [
    { id: 'session:actor-label', project: 'project', cards: [], actors: [{ id: 'actor', kind: 'external', label: 'label-only', title: '', worktree: '', outcome: 'running' }] },
    { id: 'session:empty', project: 'project', cards: [], actors: [] },
  ]
  expect(plain(render(1, snapshot))).toContain('2 more not shown: label-only, Session · project')
})

// Base header logic retained as an independent oracle for the unbounded extraction.
function legacyIdentity(session: Record<string, string>, project: string | null, name: string | null) {
  return name && (!project || name.toLowerCase() !== project.toLowerCase()) ? name : session.sessionId?.slice(0, 8) || null
}

function legacyHeader(session: Record<string, string>, columns: number, components: typeof ui & { fixedText: (props: Tree['props'], label: string) => Tree }) {
  const project = session.project && session.project !== 'unknown' ? session.project.trim() : null
  const name = typeof session.name === 'string' ? session.name.trim() : null
  const identity = legacyIdentity(session, project, name)
  const label = project || identity ? ['Session', project, identity].filter(Boolean).join(' · ') : 'Session'
  return [
    components.Box({ key: `session-rule:${session.id}`, flexDirection: 'column', children: [components.Text({ children: [''] }), components.Text({ dimColor: true, children: ['═'.repeat(Math.min(40, columns - 12))] })] }),
    components.Box({ key: `session-header:${session.id}`, children: [components.fixedText({ bold: true, wrap: 'wrap' }, label)] }),
  ]
}

function traceHeader(run: (data: Record<string, string>, columns: number, components: typeof ui & { fixedText: (props: Tree['props'], label: string) => Tree }) => Tree[], data: Record<string, string>, columns: number) {
  const calls: unknown[] = []
  const traced = (name: string) => (props: Tree['props'] = {}) => { calls.push([name, props]); return { name, props } }
  const components = { ...ui, Box: traced('Box'), Text: traced('Text'), fixedText: (props: Tree['props'], label: string) => {
    calls.push(['fixedText', props, label])
    return ui.Box({ children: [ui.Text({ ...props, children: [label] })] })
  } }
  try { return { tree: run(data, columns, components), calls, error: null } }
  catch (error) { return { calls, error: String(error) } }
}

it('differentially preserves unbounded header output, errors and ordered component calls', () => {
  const cases = [
    {}, { project: 'project' }, { project: 'unknown', name: ' Task ' }, { project: ' project ', name: 'PROJECT' },
    { project: 'project', name: 'PROJECT', sessionId: 'abcdefgh-more' }, { name: 'Task' },
    { project: '界', name: 'e\u0301' }, { project: 'project', name: 'a'.repeat(100) },
  ]
  for (const columns of [40, 70, 160]) for (const data of cases) {
    const input = { id: 'session:comparison', ...data } as Record<string, string>
    expect(traceHeader((sessionData, width, components) => hooks.compactSessionHeader(components, sessionData, width, false), input, columns))
      .toEqual(traceHeader(legacyHeader, input, columns))
  }
})

it('keeps the complete name family in budget across short narrow windows', () => {
  for (const height of [12, 16, 18, 22, 24, 30, 40, 60, 200]) {
    const tree = render(height)
    const visible = rows(tree).slice(0, height).join('')
    for (const name of names) expect(visible, `${name} in ${height} rows`).toContain(name)
    expect(shownChildren(tree).flatMap(child => rows(child)).length, `height ${height}`).toBeLessThanOrEqual(height)
    const sessions = tree.props.children!.filter((child): child is Tree => isSessionChild(child))
    for (const entry of sessions) expect(rows(entry)).toHaveLength(4)
  }
})

it('never drops a session the person opened a detail in, even past the window', () => {
  const opened = render(22)
  const lastKept = shownChildren(opened).filter(isSessionChild).length
  const target = names[12]!
  expect(lastKept).toBeLessThan(13)
  const tree = hooks.renderPane(ui, fixture(), new Set([`actor:${target}`]), new Map(), 'project', false, {
    bodyColumns: 40, bodyRows: 22, now, toggle: noop, select: noop, closeView: noop, switchScope: noop, close: noop,
  }) as Tree
  const keys = tree.props.children!.map(child => typeof child === 'string' ? '' : String(child.props.key || ''))
  expect(keys).toContain(`session:${target}`)
  // A pinned session is kept as a fixed entry; read the window rows directly.
  expect(rows(tree).slice(0, 22).join(''), 'the opened session stays inside the window').toContain(target)
  const marker = tree.props.children!.map(plain).find(line => line.includes('more not shown:')) || ''
  expect(marker).not.toContain(target)
})

it('does not claim a fully visible opened session is not shown in the exhausted branch', () => {
  const opened: Entry = { kind: 'fixed', names: ['opened'], node: text('opened') }
  const oversized: Entry = { kind: 'fixed', node: ui.Box({ height: 20, children: [text('fixed')] }) }
  const fitted = fit([opened, oversized, session('hidden')], 4)
  const visible = fitted.flatMap(entry => rows(entry.node)).slice(0, 4).join(' ')
  expect(visible).toContain('opened')
  expect(plain(fitted[0]!.node), 'the not-shown marker must exclude the visible opened entry').toBe('1 more not shown: hidden')
})

it('recomputes the exhausted marker until removing visible names stops freeing rows', () => {
  const opened = (name: string): Entry => ({ kind: 'fixed', names: [name], node: text(name) })
  const first = opened('first-opened-with-a-long-name')
  const second = opened('second')
  const oversized: Entry = { kind: 'fixed', node: ui.Box({ height: 20, children: [text('fixed')] }) }
  const fitted = fit([first, second, oversized, session('hidden')], 4)
  expect(plain(fitted[0]!.node)).toBe('1 more not shown: hidden')
  expect(fitted.flatMap(entry => rows(entry.node)).slice(0, 4).join(' ')).toContain('second')
})

it('excludes an opened session below a real exhausted marker but keeps cut sessions named', () => {
  const snapshot = reviewFixture(['opened', 'oversized', 'hidden'])
  snapshot.sessions[0]!.actors[0]!.activity = 'short detail'
  snapshot.sessions[1]!.actors[0]!.activity = 'oversized detail '.repeat(100)
  const tree = reviewRender(snapshot, 18, new Set(['actor:0', 'actor:1']), hostUi)
  const marker = tree.children!.find(child => rows(child).join('').includes('more not shown:'))!
  expect(rows(marker).join(''), 'the opened session is visible, not missing').not.toContain('opened')
  expect(rows(marker).join('')).toContain('hidden')
  expect(rows(tree).slice(0, 18).map((row: string) => row.trim()).join('')).toContain('opened details')
})

const clientHost = { ...hostUi, Client: hostUi.Text }
const clientButton = (_ui: unknown, key: string, label: string) => hostUi.Text({ key, children: [label] })

function externalRowText(snapshot: ReturnType<typeof reviewFixture>, columns = 40, client = false, expanded = new Set<string>(), separator = '') {
  const tree = client ? reviewRender(snapshot, 200, expanded, clientHost, columns, { clientButton }) : reviewRender(snapshot, 200, expanded, hostUi, columns)
  const row = hostElements(tree).find(element => element.props.key === 'actor:0')!
  return rows(row, columns).map((line: string) => line.trim()).join(separator)
}

it('names the worktree in an external row whose title is a brief heading', () => {
  const snapshot = reviewFixture(['unique-worktree'])
  snapshot.sessions[0]!.actors[0]!.label = 'Running in worktree'
  snapshot.sessions[0]!.actors[0]!.title = 'host-only (pilot and main session, never a lane): the absolute path'
  const text = externalRowText(snapshot)
  expect(text, 'external row must name its worktree').toContain('unique-worktree')
  expect(text).toContain('Running in worktree')
})

it('names a long worktree in full when the toggle elides it', () => {
  const name = 'worktree-with-a-long-and-unique-discovery-name'
  for (const title of [name, 'Different task title']) {
    const snapshot = reviewFixture([name])
    snapshot.sessions[0]!.actors[0]!.label = 'Lane'
    snapshot.sessions[0]!.actors[0]!.title = title
    for (const columns of [30, 40, 160]) expect(externalRowText(snapshot, columns), `title ${title} at ${columns}`).toContain(name)
  }
})

it('keeps a meaningful lane label in the toggle and adds no worktree line when the title names it', () => {
  const snapshot = reviewFixture(['unique-worktree'])
  snapshot.sessions[0]!.actors[0]!.label = 'Distinct lane role'
  const text = externalRowText(snapshot)
  expect(text).toContain('Distinct lane role')
  expect(text.split('unique-worktree').length - 1, 'the title line already names the worktree').toBe(1)
})

it('names every nested lane worktree, the pilot row does not show it', () => {
  const snapshot = reviewFixture(['session-name'])
  const lane = (id: string, label: string, tree: string) => ({ id, kind: 'external', label, activity: '', worktree: `/synthetic/worktrees/${tree}`, title: `${label} task`, outcome: 'running' })
  snapshot.sessions[0]!.actors = [{ id: 'actor:0', kind: 'pilot', title: 'Pilot card', activity: '', worktree: '/synthetic/worktrees/pilot-tree', outcome: 'running',
    lanes: [lane('lane:same', 'Critic A', 'pilot-tree'), lane('lane:other', 'Critic B', 'other-tree')] } as never]
  const elements = hostElements(reviewRender(snapshot, 200, new Set(), hostUi))
  const laneText = (key: string) => rows(elements.find(element => element.props.key === key)!, 40).join('')
  expect(laneText('lane:same')).toContain('Critic A')
  expect(laneText('lane:same'), 'a lane in its pilot worktree still names it').toContain('pilot-tree')
  expect(laneText('lane:other'), 'a lane in another worktree names it').toContain('other-tree')
})

it('names the worktree once when the fitted toggle still shows it', () => {
  const name = 'sixteen-chars-ab'
  for (const columns of [30, 40, 70, 160]) {
    for (const roleInferred of [false, true]) {
      const snapshot = reviewFixture([name])
      Object.assign(snapshot.sessions[0]!.actors[0]!, { label: 'Lane', title: 'Different task title', roleInferred })
      const text = externalRowText(snapshot, columns)
      expect(text.split(name).length - 1, `${columns} columns, inferred ${roleInferred}`).toBe(1)
    }
  }
})

it('names a wide-pane worktree that only the 48-cell button cap elides', () => {
  const name = 'w'.repeat(46)
  const snapshot = reviewFixture([name])
  Object.assign(snapshot.sessions[0]!.actors[0]!, { label: 'Lane', title: 'Different task title' })
  expect(externalRowText(snapshot, 160).split(name).length - 1).toBe(1)
})

it('names the worktree exactly once on both button paths, expanded or not', () => {
  const long = 'abcdefghijklmnopqrstuvwxyz'
  const cases: Array<[string, Record<string, unknown>]> = [
    [long, { label: 'Lane', title: 'Other task', roleInferred: true }],
    [long, { label: 'Lane', title: 'Other task' }],
    ['oak', { label: 'Review oak', title: 'Other task' }],
    ['oak', { label: 'Reviewer', title: 'Fix oak' }],
    ['oak', { label: 'Lane', title: 'Cloak room' }],
  ]
  for (const [name, fields] of cases) {
    for (const client of [false, true]) {
      for (const expanded of [new Set<string>(), new Set(['actor:0'])]) {
        const snapshot = reviewFixture([name])
        Object.assign(snapshot.sessions[0]!.actors[0]!, fields)
        const words: string[] = externalRowText(snapshot, 40, client, expanded, '\n').split(/[^\w.-]+/)
        expect(words.filter(word => word === name).length, `${name} ${JSON.stringify(fields)} client ${client} expanded ${expanded.size}`).toBeGreaterThanOrEqual(1)
        if (!expanded.size) expect(words.filter(word => word === name).length, `${name} ${JSON.stringify(fields)} client ${client}`).toBe(1)
      }
    }
  }
})

it('names the worktree as the pane renders it: control sequences, list titles, accented neighbours', () => {
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ['oak', { label: 'Review x\u001b]0;t\u0007oak', title: 'Other task' }, 'oak'],
    ['oak,tree', { label: 'Reviewer', title: ['oak', 'tree'] }, 'oak,tree'],
    ['oak', { label: 'Review éoak', title: 'Other task' }, 'oak'],
  ]
  for (const [name, fields, line] of cases) {
    for (const client of [false, true]) {
      const snapshot = reviewFixture([name])
      Object.assign(snapshot.sessions[0]!.actors[0]!, fields)
      const lines: string[] = externalRowText(snapshot, 40, client, new Set(), '\n').split('\n')
      expect(lines, `${name} ${JSON.stringify(fields)} client ${client}`).toContain(line)
    }
  }
})

it('shows a long worktree name whole in the client toggle, without a second line', () => {
  const name = 'abcdefghijklmnopqrstuvwxyz'
  const snapshot = reviewFixture([name])
  Object.assign(snapshot.sessions[0]!.actors[0]!, { title: 'Other task' })
  const lines: string[] = externalRowText(snapshot, 40, true, new Set(), '\n').split('\n')
  expect(lines[0]).toContain(name)
  expect(lines.filter(row => row.includes(name))).toHaveLength(1)
})

function assertHonestCut(columns: number, height: number) {
  const family = Array.from({ length: 60 }, (_, index) => `tree-${String(index).padStart(2, '0')}-abcdefghijklmnop`)
  const tree = reviewRender(reviewFixture(family), height, new Set(), hostUi, columns)
  const marker = tree.children!.find(child => rows(child, columns).join('').includes('more not shown:'))!
  for (const mode of ['glyph', 'word']) {
    const visible: string[] = rows(tree, columns, mode).slice(0, height)
    const markerRows: string[] = rows(marker, columns, mode)
    const label = markerRows.join('')
    expect(visible.join(''), 'the overflow count stays visible').toContain(`${family.length} more not shown:`)
    expect(markerRows.length, 'the marker itself must fit the visible height').toBeLessThanOrEqual(height)
    expect(label, 'a clipped name list must end with an explicit missing-name count').toMatch(/…\+\d+$/u)
    expect(markerRows.at(-1), 'the last marker row ends with the complete end marker').toMatch(/…\+\d+$/u)
    const missing = family.filter(name => !label.includes(name)).length
    expect(Number(label.match(/…\+(\d+)$/u)![1]), 'suffix counts whole names absent from the marker').toBe(missing)
    expect(visible.join(''), 'the end marker must be visible, not below the viewport').toContain(markerRows.at(-1))
    for (const line of [...visible, ...markerRows]) expect(Array.from(line).length, 'every rendered row stays within the host width').toBeLessThanOrEqual(columns)
  }
}

it.each([3, 4, 6])('honestly marks clipped discovery lists across host widths in %s rows', (height) => {
  for (const columns of [30, 40, 60, 115, 200]) assertHonestCut(columns, height)
})

it('preserves complete normal-height discovery lists even when the host cannot hold them', () => {
  const family = Array.from({ length: 60 }, (_, index) => `tree-${index}-abcdefghijklmnop`)
  for (const columns of [30, 60, 115, 200]) for (const height of [13, 18, 30]) {
    const fixed: Entry = { kind: 'fixed', node: ui.Box({ height: 100, children: [text('fixed')] }) }
    const fitted = fit([fixed, ...family.map(name => session(name))], height, columns)
    expect(rows(fitted[0]!.node, columns).join('')).toBe(`${family.length} more not shown: ${family.join(', ')}`)
  }
})
