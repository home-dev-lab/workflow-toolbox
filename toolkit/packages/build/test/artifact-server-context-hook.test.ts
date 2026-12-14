import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { artifactContextFixture } from './helpers/artifact-context-fixture.js'

function context(stdout: string): string {
  return JSON.parse(stdout).hookSpecificOutput.additionalContext
}

describe('artifact server SessionStart context', () => {
  it('tells a fresh session how to turn an absolute report path into a link when the server is live', async () => {
    const f = await artifactContextFixture()
    const hook = await f.hook()
    expect(hook.status).toBe(0)
    const output = JSON.parse(hook.stdout)
    expect(output.hookSpecificOutput.hookEventName).toBe('SessionStart')
    expect(context(hook.stdout).split('\n')).toHaveLength(1)
    expect(context(hook.stdout)).toContain('wt-artifact-server.mjs" url "<absolute-file-path>" --remote')
    expect(context(hook.stdout)).toContain('only when it exits 3')
    expect(context(hook.stdout)).toContain('when its stderr says it printed the local URL, say that the link works only on this machine')
    const result = await f.command(['url', f.report])
    expect(result.status).toBe(0)
    expect(result.stdout.trim()).toBe('http://localhost:48123/reports/report.md')
    expect(f.calls).toEqual([['probe', 48123], ['alive', 123]])
  })

  it.each([true, false])('announces a runnable remote command without CLAUDE_PLUGIN_ROOT (tailnet available: %s)', async (available) => {
    const f = await artifactContextFixture(available ? 'https://fixture.example/artifacts' : null)
    const announcement = context((await f.hook()).stdout)
    const announced = /run (node .+?) and hand over/.exec(announcement)?.[1]
    expect(announced).toBeDefined()
    expect(announced).toContain('--remote')
    const run = await f.command(announcedArgs(String(announced), f.report))
    expect(run.stderr).toBe(available ? '' : 'artifact server has no remote URL: tailscale reported no IPv4 address\n')
    expect(run.status).toBe(available ? 0 : 3)
    expect(run.stdout).toBe(available ? 'https://fixture.example/artifacts/reports/report.md\n' : '')
    expect(announcement).not.toContain('${')
  })
})

function announcedArgs(command: string, report: string) {
  const match = /^node "([^"]+)" url "<absolute-file-path>" --remote$/.exec(command)
  expect(match?.[1]).toBe(fileURLToPath(new URL('../../../../plugin/bin/wt-artifact-server.mjs', import.meta.url)))
  return ['url', report, '--remote']
}

describe('artifact server SessionStart context — the fallback after exit 3', () => {
  it('announces a fallback that the exit-3 stderr matches and that prints the local link when run as told', async () => {
    const f = await artifactContextFixture()
    const announcement = context((await f.hook()).stdout)
    expect(announcement).toContain('its stderr says the server has no remote URL, run the command without --remote')
    const first = await f.command(['url', f.report, '--remote'])
    expect(first.status).toBe(3)
    expect(first.stderr).toContain('has no remote URL')
    const second = await f.command(['url', f.report])
    expect(second.status).toBe(0)
    expect(second.stdout).toBe('http://localhost:48123/reports/report.md\n')
    expect(second.stderr).toBe('artifact server has no remote URL: tailscale reported no IPv4 address; printed the local URL\n')
    expect(announcement).toContain('when its stderr says it printed the local URL')
    expect(second.stderr).toContain('printed the local URL')
  })

  it('keeps the local-only caveat off a fallback that prints a tailnet link after a restart', async () => {
    const f = await artifactContextFixture()
    const announcement = context((await f.hook()).stdout)
    expect((await f.command(['url', f.report, '--remote'])).status).toBe(3)
    f.setRemote()
    const second = await f.command(['url', f.report])
    expect(second.status).toBe(0)
    expect(second.stdout).toBe('https://fixture.example/artifacts/reports/report.md\n')
    expect(second.stderr).not.toContain('printed the local URL')
    expect(announcement).toMatch(/hand over what it prints; when its stderr says it printed the local URL, say that the link works only on this machine/)
  })
})

describe('artifact server SessionStart context — source and availability', () => {
  it('is silent after a compaction, live server or not', async () => {
    expect((await (await artifactContextFixture()).hook('compact')).stdout).toBe('')
    expect((await (await artifactContextFixture(null, false)).hook('compact')).stdout).toBe('')
  })

  it('keeps its startup output unchanged: the same text as a payload with no source', async () => {
    const f = await artifactContextFixture()
    const startup = (await f.hook('startup')).stdout
    expect(startup).toContain('Artifact server is running')
    expect((await f.hook()).stdout).toBe(startup)
  })

  it('reports unknown without link instructions when the server is stopped', async () => {
    const f = await artifactContextFixture(null, false)
    const result = await f.hook()
    expect(result.status).toBe(0)
    expect(context(result.stdout)).toMatch(/status is unknown.*no live server was verified/i)
    expect(context(result.stdout)).not.toContain('wt-artifact-server.mjs" url')
    expect(f.calls).toEqual([])
  })

  it('is registered for SessionStart and the skill names the handoff moment and absolute path', () => {
    const manifest = JSON.parse(readFileSync(new URL('../../../../plugin/.claude-plugin/plugin.json', import.meta.url), 'utf8')) as {
      hooks: { SessionStart: Array<{ hooks: Array<{ command: string }> }> }
    }
    const commands = manifest.hooks.SessionStart.flatMap((entry) => entry.hooks.map((hook) => hook.command))
    expect(commands.some((command) => command.includes('wt-artifact-server-context-hook.mjs'))).toBe(true)
    const skill = readFileSync(new URL('../../../../plugin/skills/artifact-server/SKILL.md', import.meta.url), 'utf8')
    expect(skill).toContain('argument-hint: "[absolute-file-path]"')
    expect(skill).toMatch(/hand(?:ing)? (?:the user )?(?:a |the )?(?:report|artifact).*path/i)
  })
})
