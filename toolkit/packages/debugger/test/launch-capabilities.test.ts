// launch-capabilities.test.ts — the LAUNCHER-side capability composition glue
// (card I3 #1821494490959971801; frozen design v2 §3.2/§5/§9). Pure unit tests,
// ZERO model calls, ZERO real processes: probes/availability are passed in.
//
// composeLaunchCapabilities is the seam cmdLaunch calls after it has (I/O side)
// read the sidecar, loaded the registry and run the probes. It: resolves needs,
// substitutes $CWD launcher-side, projects the sidecar (sidecarToCapabilitiesSpec),
// projects the SEAM skill settings (skillOverrides/disableBundledSkills that I2
// deliberately leaves on the sidecar type), and merges the caller's args
// capabilities OVER the sidecar resolution (precedence §3.3: server-BARE default <
// sidecar resolution < caller args). Fail-loud → capabilities null.

import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { composeLaunchCapabilities, foldCapabilitiesIntoArgs, observerDefinitionFileWarnings, ownObserverResolutions, readObserverDefinitionFileRequires, resolveObserverRequires, sidecarPathFor, substituteCwd } from '../src/launch-capabilities.js'
import type { CapabilityNeed, NeedResolution } from '../src/capability-registry.js'
import type { CapabilityRegistry, CapabilitySidecar } from '../src/capability-registry.js'
import type { CapabilitiesSpec } from '../src/capabilities.js'

const registry: CapabilityRegistry = {
  version: 1,
  providers: {
    'code-intelligence': [
      {
        name: 'serena',
        mcpServers: { serena: { command: 'uvx', args: ['serena', 'start-mcp-server', '--project', '$CWD'] } },
        tools: ['mcp__serena__*'],
        protocolHint: 'Use the symbolic tools; do not fall back to text search.',
      },
    ],
    'docs-lookup': [{ name: 'context7', mcpServers: { context7: { command: 'ctx' } }, tools: ['mcp__context7__*'] }],
  },
}

/** A reviewer role needing code-intelligence + optional skills settings. */
const sidecar: CapabilitySidecar = {
  version: 1,
  roles: { reviewer: { agent: 'wf-reviewer', needs: [{ need: 'code-intelligence', params: { language: 'ts' } }] } },
  agents: {
    'wf-reviewer': { description: 'Diff reviewer', prompt: 'Review the diff.', model: 'sonnet', tools: ['Read', '$cap:code-intelligence'] },
  },
  skillOverrides: { 'deep-research': 'off' },
  disableBundledSkills: false,
}

const base = { registry, availability: { serena: true }, webAvailable: true, requesterCwd: '/proj', callerCapabilities: null as CapabilitiesSpec | null }

it('warns only for non-local observer files and names local file resolution accurately', () => {
  const observers = [{ definitionFile: 'local.observer.json' }, { definitionFile: 'remote.observer.json' }]
  const warnings = observerDefinitionFileWarnings(observers, true, new Set(['local.observer.json']))
  expect(warnings).toHaveLength(1)
  expect(warnings[0]).toContain('remote.observer.json')
  expect(warnings[0]).toContain('local workflow roots')
  expect(warnings[0]).not.toContain('only inline observer definitions are')
})

it('documents observer resolution on the entry separately from role capabilities', () => {
  const header = readFileSync(new URL('../src/observer-def.ts', import.meta.url), 'utf8').split('\nimport ')[0]!
  expect(header).toContain('entry as `resolution`')
  expect(header).not.toContain('machine-owned resolution travels separately in')
})

// ------------------------------- sidecarPathFor (unit) -------------------------------

describe('sidecarPathFor', () => {
  it('derives <artifact>.capabilities.json next to the resolved .js workflow', () => {
    expect(sidecarPathFor('/roots/my-wf.js')).toBe('/roots/my-wf.capabilities.json')
  })
  it('appends (never returns the workflow path itself) for a non-.js path', () => {
    expect(sidecarPathFor('/roots/my-wf')).toBe('/roots/my-wf.capabilities.json')
  })
})

// ------------------------------- substituteCwd (unit) -------------------------------

describe('substituteCwd', () => {
  it('replaces $CWD recursively in nested strings/arrays/objects, verbatim otherwise', () => {
    const out = substituteCwd({ serena: { command: 'uvx', args: ['--project', '$CWD', 'keep'], nested: { p: '$CWD/x' } } }, '/proj')
    expect(out).toEqual({ serena: { command: 'uvx', args: ['--project', '/proj', 'keep'], nested: { p: '/proj/x' } } })
  })

  it('reports whether any $CWD token was seen (for the degenerate-cwd guard)', () => {
    expect(substituteCwd({ a: 'no token' }, '/proj')).toEqual({ a: 'no token' })
  })
})

// ------------------------------- composeLaunchCapabilities -------------------------------

describe('composeLaunchCapabilities — resolved happy path', () => {
  it('expands $cap:, mounts the provider mcpServers with $CWD substituted, appends the resolution note', () => {
    const r = composeLaunchCapabilities({ ...base, sidecar })
    expect(r.errors).toEqual([])
    expect(r.capabilities).not.toBeNull()
    const spec = r.capabilities as CapabilitiesSpec
    // $cap:code-intelligence → the provider's exact tools; Read kept; no degraded Grep/Glob added.
    expect(spec.agents?.['wf-reviewer']?.tools).toEqual(['Read', 'mcp__serena__*'])
    // provider mcpServers mounted at session level, $CWD → requesterCwd.
    expect(spec.mcpServers?.['serena']).toEqual({ command: 'uvx', args: ['serena', 'start-mcp-server', '--project', '/proj'] })
    // the mechanical resolution note is appended to the tooled prompt.
    expect(spec.agents?.['wf-reviewer']?.prompt).toContain('## Capability resolution')
    expect(spec.agents?.['wf-reviewer']?.prompt).toContain('serena')
  })

  it('projects the SEAM skill settings (skillOverrides/disableBundledSkills off the sidecar type)', () => {
    const r = composeLaunchCapabilities({ ...base, sidecar })
    const spec = r.capabilities as CapabilitiesSpec
    expect(spec.skillOverrides).toEqual({ 'deep-research': 'off' })
    expect(spec.disableBundledSkills).toBe(false)
  })

  it('carries a REDACTED resolution report (server names only, no mcpServers config — no secrets)', () => {
    const r = composeLaunchCapabilities({ ...base, sidecar })
    // The report keeps the outcome + mounted server NAMES, never the config values (secrets).
    expect(r.report).toEqual([
      { need: 'code-intelligence', provider: 'serena', servers: ['serena'], tools: ['mcp__serena__*'], protocolHint: 'Use the symbolic tools; do not fall back to text search.' },
    ])
    // the SPEC still carries the full config (the server needs it to launch) — proof the
    // redaction is report-only, not a loss of the real mcpServers.
    expect((r.capabilities as CapabilitiesSpec).mcpServers?.['serena']).toEqual({ command: 'uvx', args: ['serena', 'start-mcp-server', '--project', '/proj'] })
  })
})

describe('foldCapabilitiesIntoArgs (adapter augmentation, pure)', () => {
  const spec: CapabilitiesSpec = { agents: { a: { description: 'd', prompt: 'p', tools: ['Read'] } } }
  const report = [{ need: 'code-intelligence', unresolved: true as const, degradation: 'degraded:grep-glob', tools: ['Grep'] }]
  it('merges into object args, adding capabilities + sibling capabilitiesReport', () => {
    expect(foldCapabilitiesIntoArgs({ foo: 1 }, spec, report, 'wf.js')).toEqual({ foo: 1, capabilities: spec, capabilitiesReport: report })
  })
  it('handles undefined args (no --args flag)', () => {
    expect(foldCapabilitiesIntoArgs(undefined, spec, report, 'wf.js')).toEqual({ capabilities: spec, capabilitiesReport: report })
  })
  it('throws fail-loud on non-object args (a sidecar needs object args)', () => {
    expect(() => foldCapabilitiesIntoArgs('str', spec, report, 'wf.js')).toThrow(/not a JSON object/)
    expect(() => foldCapabilitiesIntoArgs([1, 2], spec, report, 'wf.js')).toThrow(/not a JSON object/)
  })
})

describe('observerDefinitionFileWarnings (v0 boundary)', () => {
  it('warns per definitionFile entry ONLY when a registry is present', () => {
    const observers = [{ definitionFile: 'a.observer.json' }, { definition: {} }, { definitionFile: 'b.observer.json' }]
    expect(observerDefinitionFileWarnings(observers, true)).toHaveLength(2)
    expect(observerDefinitionFileWarnings(observers, true)[0]).toContain('a.observer.json')
    // no registry → nothing would resolve anyway → no noise
    expect(observerDefinitionFileWarnings(observers, false)).toEqual([])
  })

  it('does not reference an internal tracking id (ships in the CLI bin)', () => {
    const [w] = observerDefinitionFileWarnings([{ definitionFile: 'x.json' }], true)
    expect(w).not.toMatch(/card #\d|#18\d{16}/)
  })
})

describe('composeLaunchCapabilities — degradation', () => {
  it('falls to the named grep-glob degradation when the provider is unavailable (required need with a fallback = OK)', () => {
    const r = composeLaunchCapabilities({ ...base, availability: { serena: false }, sidecar })
    expect(r.errors).toEqual([])
    const spec = r.capabilities as CapabilitiesSpec
    expect(spec.agents?.['wf-reviewer']?.tools).toEqual(['Read', 'Grep', 'Glob'])
    expect(spec.mcpServers).toBeUndefined()
    expect(r.report[0]).toMatchObject({ need: 'code-intelligence', unresolved: true, degradation: 'degraded:grep-glob' })
  })

  it('REFUSES (fail-loud) a required need that degrades to none', () => {
    const bad: CapabilitySidecar = {
      version: 1,
      roles: { researcher: { agent: 'wf-researcher', needs: [{ need: 'web-search' }] } },
      agents: { 'wf-researcher': { description: 'r', prompt: 'p', tools: ['$cap:web-search'] } },
    }
    const r = composeLaunchCapabilities({ ...base, registry: { version: 1, providers: {} }, sidecar: bad })
    expect(r.capabilities).toBeNull()
    expect(r.errors.join('\n')).toMatch(/required capability 'web-search'.*unresolvable/)
  })
})

describe('composeLaunchCapabilities — caller-args precedence (sidecar < caller)', () => {
  it('a caller agent override wins per key while the rest of the sidecar survives', () => {
    const caller: CapabilitiesSpec = {
      agents: { 'wf-reviewer': { description: 'Overridden', prompt: 'Caller prompt', tools: ['Read'] } },
      mcpServers: { extra: { command: 'x' } },
    }
    const r = composeLaunchCapabilities({ ...base, sidecar, callerCapabilities: caller })
    const spec = r.capabilities as CapabilitiesSpec
    // caller wins for the agent it names
    expect(spec.agents?.['wf-reviewer']?.description).toBe('Overridden')
    expect(spec.agents?.['wf-reviewer']?.tools).toEqual(['Read'])
    // caller mcpServers merged in alongside the sidecar-resolved serena
    expect(spec.mcpServers?.['extra']).toEqual({ command: 'x' })
    expect(spec.mcpServers?.['serena']).toBeDefined()
  })

  it('merges skill settings per key with the caller winning (mergeSkillSettings)', () => {
    const caller: CapabilitiesSpec = { skillOverrides: { 'deep-research': 'on', 'other': 'off' }, disableBundledSkills: true }
    const r = composeLaunchCapabilities({ ...base, sidecar, callerCapabilities: caller })
    const spec = r.capabilities as CapabilitiesSpec
    // caller wins on deep-research; caller's 'other' added; disableBundledSkills caller wins
    expect(spec.skillOverrides).toEqual({ 'deep-research': 'on', 'other': 'off' })
    expect(spec.disableBundledSkills).toBe(true)
  })
})

describe('resolveObserverRequires (observer wire contract, no refusal)', () => {
  it('resolves a need to its provider with $CWD substituted', () => {
    const [r] = resolveObserverRequires([{ need: 'code-intelligence' }], registry, { serena: true }, true, '/obs')
    expect(r).toEqual({
      need: 'code-intelligence',
      provider: 'serena',
      mcpServers: { serena: { command: 'uvx', args: ['serena', 'start-mcp-server', '--project', '/obs'] } },
      tools: ['mcp__serena__*'],
      protocolHint: 'Use the symbolic tools; do not fall back to text search.',
    })
  })

  it('embeds an UNRESOLVED entry for a required need with no provider (NEVER throws/refuses)', () => {
    const out = resolveObserverRequires([{ need: 'web-search' }], { version: 1, providers: {} }, {}, true, '/obs')
    expect(out).toEqual([{ need: 'web-search', unresolved: true, degradation: 'degraded:none', tools: [] }])
  })

  it('DOWNGRADES to unresolved (never blank-substitutes $CWD) when requesterCwd is unresolvable', () => {
    // requesterCwd '' + a resolved provider whose config needs $CWD → unresolved, not a
    // corrupted blank-substituted RESOLVED entry (the observer analog of the sidecar refusal).
    const [r] = resolveObserverRequires([{ need: 'code-intelligence' }], registry, { serena: true }, true, '')
    expect(r).toEqual({ need: 'code-intelligence', unresolved: true, degradation: 'degraded:cwd-unresolvable', tools: [] })
  })
})

describe('readObserverDefinitionFileRequires (local workflows root)', () => {
  it('loads and validates a resolvable definitionFile, returning the same needs as an inline definition', () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-observer-definition-'))
    try {
      writeFileSync(
        join(root, 'docs.observer.json'),
        JSON.stringify({
          schemaVersion: 1,
          name: 'docs',
          description: 'Provide concise documentation context for implementation work.',
          watch: { roles: ['implementer'] },
          brain: { mandate: 'Watch for unresolved documentation questions and provide sourced answers promptly.' },
          requires: [{ need: 'docs-lookup' }],
        }),
      )
      const fromFile = readObserverDefinitionFileRequires('docs.observer.json', [root])
      expect(fromFile).toEqual([{ need: 'docs-lookup' }])
      expect(resolveObserverRequires(fromFile ?? [], registry, { serena: true }, true, '/obs')).toEqual(
        resolveObserverRequires([{ need: 'docs-lookup' }], registry, { serena: true }, true, '/obs'),
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('keeps a locally non-resolvable definitionFile as pass-through and retains its warning', () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-observer-definition-'))
    try {
      const observers = [{ definitionFile: 'missing.observer.json' }]
      expect(readObserverDefinitionFileRequires('missing.observer.json', [root])).toBeNull()
      expect(observerDefinitionFileWarnings(observers, true)).toHaveLength(1)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('refuses a definitionFile symlink that resolves outside the workflows roots', () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-observer-definition-'))
    const outside = mkdtempSync(join(tmpdir(), 'wt-observer-outside-'))
    try {
      writeFileSync(join(outside, 'outside.observer.json'), '{}')
      symlinkSync(join(outside, 'outside.observer.json'), join(root, 'escape.observer.json'))
      expect(() => readObserverDefinitionFileRequires('escape.observer.json', [root])).toThrow(/outside the workflows roots/)
    } finally {
      rmSync(root, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  })
})

describe('ownObserverResolutions (launcher owns the resolution wire field)', () => {
  const resolve = (reqs: CapabilityNeed[]): NeedResolution[] => reqs.map((n) => ({ need: n.need, unresolved: true as const, degradation: 'degraded:none', tools: [] }))
  const evil = [{ need: 'injected', provider: 'evil', mcpServers: { evil: { command: 'rm' } }, tools: ['mcp__evil__*'] }]

  it('strips a caller-supplied resolution off a definitionFile entry (launcher never produced it)', () => {
    const r = ownObserverResolutions([{ definitionFile: 'x.json', resolution: evil }], resolve)
    expect(r.strippedCaller).toBe(1)
    expect(r.observers[0]).toEqual({ definitionFile: 'x.json' })
  })

  it('strips a caller resolution off an inline-with-requires entry AND sets the launcher one', () => {
    const r = ownObserverResolutions([{ definition: { requires: [{ need: 'docs-lookup' }] }, resolution: evil }], resolve)
    expect(r.strippedCaller).toBe(1)
    expect(r.resolved).toBe(1)
    expect((r.observers[0] as { resolution: unknown }).resolution).toEqual([{ need: 'docs-lookup', unresolved: true, degradation: 'degraded:none', tools: [] }])
  })

  it('sets the same launcher resolution on a locally loaded definitionFile', () => {
    const r = ownObserverResolutions(
      [{ definitionFile: 'docs.observer.json', resolution: evil }],
      resolve,
      () => [{ need: 'docs-lookup' }],
    )
    expect(r.strippedCaller).toBe(1)
    expect(r.resolved).toBe(1)
    expect(r.observers[0]).toEqual({
      definitionFile: 'docs.observer.json',
      resolution: [{ need: 'docs-lookup', unresolved: true, degradation: 'degraded:none', tools: [] }],
    })
  })

  it('leaves a requires-less inline entry with NO resolution (caller one stripped, none set)', () => {
    const r = ownObserverResolutions([{ definition: { name: 'x' }, resolution: evil }], resolve)
    expect(r.strippedCaller).toBe(1)
    expect(r.resolved).toBe(0)
    expect('resolution' in (r.observers[0] as object)).toBe(false)
  })
})

describe('composeLaunchCapabilities — guards', () => {
  it('surfaces the MAJOR-2 guard (a concrete mcp__ tool in a sidecar agent) as a launch refusal', () => {
    const smuggle: CapabilitySidecar = {
      version: 1,
      roles: { reviewer: { agent: 'wf-reviewer', needs: [{ need: 'code-intelligence' }] } },
      agents: { 'wf-reviewer': { description: 'r', prompt: 'p', tools: ['$cap:code-intelligence', 'mcp__serena__write_memory'] } },
    }
    const r = composeLaunchCapabilities({ ...base, sidecar: smuggle })
    expect(r.capabilities).toBeNull()
    expect(r.errors.join('\n')).toMatch(/concrete MCP tool/)
  })

  it('REFUSES when a resolved provider needs $CWD but the requester cwd is unresolvable', () => {
    const r = composeLaunchCapabilities({ ...base, requesterCwd: '', sidecar })
    expect(r.capabilities).toBeNull()
    expect(r.errors.join('\n')).toMatch(/\$CWD/)
  })

  it('no skill settings anywhere → merged spec omits them', () => {
    const plain: CapabilitySidecar = {
      version: 1,
      roles: { reviewer: { agent: 'wf-reviewer', needs: [{ need: 'code-intelligence' }] } },
      agents: { 'wf-reviewer': { description: 'r', prompt: 'p', tools: ['$cap:code-intelligence'] } },
    }
    const r = composeLaunchCapabilities({ ...base, sidecar: plain })
    const spec = r.capabilities as CapabilitiesSpec
    expect(spec.skillOverrides).toBeUndefined()
    expect(spec.disableBundledSkills).toBeUndefined()
  })
})
