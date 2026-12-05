import { expect, it } from 'vitest'
import { validationProblems } from '../../../test-support/plugin-validation.mjs'

const bin = 'bin: claude.ai refuses a plugin with files in its bin/ folder, though Claude Code loads it. To publish there, move the files to another folder and run them by path.'
const icon = '.claude-plugin/plugin.json icon: No icon (ICON_MISSING). Add an icon.'
const failed = '✘ Validation failed (--strict treats warnings as errors)'
const warnings = (items: string[], directory = '') => `⚠ Found ${items.length} ${directory}warning${items.length === 1 ? '' : 's'}:\n${items.map((item) => `  ❯ ${item}`).join('\n')}`
const captured = `${warnings([bin])}\n${warnings([icon], 'plugin directory ')}\nThese plugin directory checks do not change the result below.\n${failed}`

it('accepts only the pinned strict warning and the separate icon advisory', () => {
  expect(validationProblems(1, captured)).toEqual([])
  expect(validationProblems(0, `${warnings([icon], 'plugin directory ')}\n✔ Validation passed`)).toEqual([])
  expect(validationProblems(0, '✔ Validation passed')).toEqual([])
  expect(validationProblems(1, `\u001b[33m${captured}\u001b[0m`)).toEqual([])
})
it.each(['unknown compatibility warning', `${bin} Additional warning.`])('rejects an injected unknown warning: %s', (unknown) => {
  expect(validationProblems(1, captured.replace(warnings([bin]), warnings([bin, unknown])))).toContain(unknown)
})
it('rejects errors even beside the known warning', () => {
  expect(validationProblems(1, `${captured}\n✘ Found 1 error:\n  ❯ hooks: invalid module`)).toContain('hooks: invalid module')
  expect(validationProblems(1, captured.replace('plugin directory warning:', 'plugin directory error:'))).toContain(icon)
})
it('does not allow the advisory icon warning to explain a strict failure', () => {
  expect(validationProblems(1, `${warnings([icon], 'plugin directory ')}\n${failed}`)).not.toEqual([])
  expect(validationProblems(1, `${warnings([icon])}\n${failed}`)).toContain(icon)
})
it('rejects unknown directory diagnostics and unparsed warning counts', () => {
  expect(validationProblems(0, `${warnings(['hooks: new advisory'], 'plugin directory ')}\nValidation passed`)).toContain('hooks: new advisory')
  expect(validationProblems(1, captured.replace('Found 1 warning:', 'Found 2 warnings:'))).toContain('incomplete diagnostic section')
})
it.each([null, 2, 0])('rejects unexpected status %s for a strict failure', (status) => {
  expect(validationProblems(status, captured)).not.toEqual([])
})
it('rejects missing verdicts and diagnostics without a classified section', () => {
  expect(validationProblems(0, '')).not.toEqual([])
  expect(validationProblems(0, '❯ unknown\nValidation passed')).toContain('unclassified diagnostic: unknown')
})

// Path-free, verbatim excerpts from the Claude Code 2.1.337 host capture.
const pluginInformation = `  ❯ ./hooks.js hooks: session.start, command.run{command=wir}, ui.render{component=Pane} (default matcher key: plugin), ui.render{component=PromptHint}, ui.message
  ❯ ./hooks.js answers its own command: command.run{command=wir}
  ❯ ./hooks.js calls: $.clock.every, $.command.register, $.env.get, $.process.run, $.ui.close, $.ui.invalidate, $.ui.log, $.ui.open, $.ui.resolve
  ❯ ./hooks.js spelled at $.command.register: wir
  ❯ ./hooks.js may use terminal on $.process
  ❯ ./hooks.js may use sandbox on $.process
  ❯ ./hooks.js env writes: nothing
  ❯ ./hooks.js env reads: CLAUDE_CONFIG_DIR, HOME, USERPROFILE, WT_SUITE_LOCK_DIR, WT_WHAT_IS_RUNNING_SNAPSHOT_FILE, XDG_STATE_HOME`
const pluginProvides = `Provides:

  ❯ modules: hooks/hooks.js
  ❯ hooks: PreToolUse Write|Edit|MultiEdit command "node \\"\${CLAUDE_PLUGIN_ROOT}/bin/wt-stray-tool-markup-guard-hook.mjs\\""`
const smallInformation = `  ❯ ./hooks.js hooks: tool.call{tool=WebSearch}
  ❯ ./hooks.js gating hook without .catch: tool.call{tool=WebSearch}
  ❯ ./hooks.js calls: $.clock.now, $.clock.sleep, $.env.get, $.fs.exists (via providersFor), $.fs.read (via bestPages, readPages, searchablePages), $.http.fetch (via engineFetch), $.mcp.call, $.session.id (via exaRefusalNotice), $.store.get (via exaRefusalNotice), $.store.set (via exaRefusalNotice), $.tool.list, $.ui.log
  ❯ ./hooks.js env writes: nothing
  ❯ ./hooks.js env reads: BRAVE_API_KEY, BRAVE_SEARCH_API_KEY, EXA_API_KEY, HOME, HOMEDRIVE, HOMEPATH, USERPROFILE`
const smallProvides = `Provides:

  ❯ modules: hooks/hooks.js
  ❯ skills: wt-deep-search:deep-search
  ❯ bin: ask.mjs
  ❯ bin: deep.mjs`
const aboutChecks = 'About these checks:\n\n  ❯ hooks/hooks.json names a hooks module (a code file listed under `modules`). The plugin directory has rules of its own for such code, and these checks apply none of them, so passing here does not mean the directory accepts the plugin. The developer portal\'s own validation applies those rules.'

it.each([
  ['plugin/', pluginInformation, pluginProvides],
  ['plugins/wt-deep-search', smallInformation, smallProvides],
])('accepts captured informational sections for %s', (_name, information, provides) => {
  const output = `Validating hooks: hooks/hooks.json\n\n${information}\n\n${warnings([bin])}\n\n${provides}\n\n${warnings([icon], 'plugin directory ')}\n\n${aboutChecks}\n\n${failed}`
  expect(validationProblems(1, output)).toEqual([])
})

it('accepts future informational headings and capability lines without an allow-list', () => {
  const output = `${warnings([bin])}\nFuture capabilities:\n  ❯ a new capability\nℹ Advice (does not change the verdict):\n  ❯ new advice\n${failed}`
  expect(validationProblems(1, output)).toEqual([])
})

it.each(['new warning', './hooks.js may use terminal on $.process', 'modules: hooks/hooks.js'])(
  'rejects any unpinned diagnostic inside a counted section: %s', (diagnostic) => {
    const output = `Provides:\n  ❯ informational\n${warnings([bin, diagnostic])}\n${failed}`
    expect(validationProblems(1, output)).toContain(diagnostic)
  },
)

it.each(['Provides:', 'Validating hooks: hooks/hooks.json', 'About these checks:'])(
  'does not let %s fill an incomplete diagnostic section', (heading) => {
    const output = `⚠ Found 2 warnings:\n  ❯ ${bin}\n${heading}\n  ❯ ${bin}\n${failed}`
    expect(validationProblems(1, output)).toContain('incomplete diagnostic section')
  },
)

it('rejects excess diagnostic bullets until an informational heading begins', () => {
  expect(validationProblems(1, `${warnings([bin])}\n  ❯ extra warning\n${failed}`))
    .toContain('unclassified diagnostic: extra warning')
})

it('rejects errors and unexpected verdicts after informational sections', () => {
  expect(validationProblems(1, `${smallProvides}\n✘ Found 1 error:\n  ❯ broken module\n${failed}`))
    .toContain('broken module')
  expect(validationProblems(1, `${warnings([bin])}\n${smallProvides}\n✘ Validation failed (other reason)`))
    .toContain('unexpected validator result (exit 1)')
})

// Counterexamples from the external review of this parser (2026-12-05).
it('reads a count heading whose glyph carries the emoji presentation selector', () => {
  const output = `${warnings([bin])}\n⚠️ Found 1 warning:\n  ❯ hooks: invalid module\n${failed}`
  expect(validationProblems(1, output)).toContain('hooks: invalid module')
})

it('reports an uncounted heading that names problems instead of reading it as information', () => {
  for (const heading of ['Errors:', 'Warnings:', '⚠ Warnings:']) {
    const output = `${warnings([bin])}\n${heading}\n  ❯ hooks: invalid module\n${failed}`
    expect(validationProblems(1, output)).toContain(`unrecognized diagnostic heading: ${heading}`)
  }
})

it('exempts only the exact icon advisory, never a bullet that extends it', () => {
  const output = `${warnings([`${icon} hooks: invalid module`], 'plugin directory ')}\nValidation passed`
  expect(validationProblems(0, output)).toContain(`${icon} hooks: invalid module`)
})

it('rejects text carried on a count heading line', () => {
  expect(validationProblems(0, 'Found 0 errors: hooks: invalid module\nValidation passed'))
    .toContain('text after a count heading: hooks: invalid module')
})

it('reads the verdict as a whole line and refuses contradictory verdicts', () => {
  expect(validationProblems(0, 'Validation passed: false\n✘ Validation failed')).toContain('unexpected validator result (exit 0)')
})

it('accepts the icon advisory in the longer wording a later host prints', () => {
  const hostIcon = '.claude-plugin/plugin.json icon: No icon (ICON_MISSING). No icon found in the plugin. The validator looked for `icon` in plugin.json and for a file at .claude-plugin/icon.png or .svg, assets/icon.png or .svg, or a similar path.'
  expect(validationProblems(0, `${warnings([hostIcon], 'plugin directory ')}\n✔ Validation passed`)).toEqual([])
})
