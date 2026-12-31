import { describe, expect, it, vi } from 'vitest'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isolatedModule } from './helpers/isolated-module.js'

const CLI = new URL('../../../../plugin/bin/wt-artifact-server.mjs', import.meta.url)
const CHECK = new URL('../../../../plugin/bin/lib/artifact-script-check.mjs', import.meta.url)

async function command(source: string, args: string[] = [], extension = '.html', options: { target?: string; readError?: string } = {}) {
  const output = { stdout: '', stderr: '', exitCode: 0 }
  const probe = vi.fn(async () => ({ verdict: 'reachable' }))
  const decision = { artifactUrlResult: vi.fn(() => ({ url: 'https://example.test/report', remote: true })),
    checkArtifactUrl: probe, formatArtifactCheck: () => 'reachable', ARTIFACT_CHECK_EXIT_CODES: { reachable: 0 } }
  const check = await isolatedModule(CHECK, {}, {})
  const read = vi.fn(() => {
    if (options.readError) throw Object.assign(new Error('read failed'), { code: options.readError })
    return Buffer.from(source)
  })
  const host = await isolatedModule(new URL('../../../../plugin/bin/lib/host/artifact-script-source.mjs', import.meta.url), {
    'node:fs': { readFileSync: read, realpathSync: () => options.target ?? `report${extension}` }, 'node:path': path,
  }, {})
  const process = { argv: ['node', fileURLToPath(CLI), 'url', `report${extension}`, ...args],
    stdout: { write: (s: string) => { output.stdout += s } },
    stderr: { write: (s: string) => { output.stderr += s } },
    get exitCode() { return output.exitCode }, set exitCode(n: number) { output.exitCode = n } }
  const imports = Object.fromEntries(['node:child_process', 'node:crypto', 'node:http', 'node:fs/promises',
    './lib/artifact-markdown-title.mjs', './lib/artifact-mermaid.mjs', './lib/host/artifact-assets.mjs',
    './lib/artifact-tailnet.mjs', './lib/artifact-tailnet-admission.mjs', './lib/host/procfs.mjs',
    './lib/host/adapter.mjs', './lib/host/artifact-control-claim.mjs', './lib/plugin-options.mjs',
    './lib/host/process-signal-boundary.mjs', './lib/host/artifact-media.mjs'].map((name) => [name, {}]))
  await isolatedModule(CLI, { ...imports, 'node:path': path, 'node:url': { fileURLToPath },
    'node:fs': { readFileSync: () => Buffer.from(source) }, './lib/artifact-server.mjs': decision,
    './lib/artifact-script-check.mjs': check, './lib/cli-help.mjs': { handleHelpFlag: () => {} },
    './lib/host/artifact-script-source.mjs': host,
    './lib/host/entry-guard.mjs': { isInvokedDirectly: () => true } }, { process, Buffer, URL })
  return { ...output, decision, probe, read }
}

describe('artifact links refuse scripts blocked by the served policy', () => {
  it.each(['', '<!-- wt-artifact-server: annotatable -->\n'])('refuses inline scripts in mode %j', async (marker) => {
    const result = await command(`${marker}<script>render()</script>`)
    expect(result.stdout).toBe('')
    expect(result.exitCode).toBe(3)
    expect(result.stderr.split('\n').filter(Boolean)).toEqual([
      'This page’s scripts are blocked by its served policy; the reader may see empty content or dead buttons.',
      'Add this exact first line: <!-- wt-artifact-server: rich -->',
    ])
  })
  it.each(['', 'rich', 'interactive', 'annotatable'])('refuses off-site scripts with marker %j', async (mode) => {
    const result = await command(`<!-- wt-artifact-server: ${mode} -->\n<script src="https://cdn.example.test/app.js"></script>`)
    expect(result.stdout).toBe('')
    expect(result.exitCode).toBe(3)
    expect(result.stderr).toContain('scripts with an absolute address')
    expect(result.stderr).toContain('Put the script in the page')
    if (mode === 'rich' || mode === 'interactive') {
      expect(result.stderr.split('\n')[1]).toBe('Put the script in the page.')
      expect(result.stderr).not.toContain('first line')
    } else expect(result.stderr).toContain('Add this exact first line: <!-- wt-artifact-server: rich -->')
  })
  it.each(['', '<!-- wt-artifact-server: annotatable -->\n'])('refuses inline modules with marker %j', async (marker) => {
    expect(await command(`${marker}<script type="module">render()</script>`)).toMatchObject({ stdout: '', exitCode: 3 })
  })
  it.each(['', 'rich', 'annotatable'])('refuses local script files with marker %j', async (mode) => {
    const result = await command(`<!-- wt-artifact-server: ${mode} -->\n<script src="./app.js"></script>`)
    expect(result).toMatchObject({ stdout: '', exitCode: 3 })
    expect(result.stderr).toContain('script files are blocked')
  })
})

describe('artifact text scan handles tag boundaries and served files', () => {
  it.each(['onclick="render()"', "onchange='render()'", 'onload=render()'])('refuses an inline handler %s', async (attribute) => {
    const result = await command(`<button ${attribute}>render</button>`)
    expect(result).toMatchObject({ stdout: '', exitCode: 3 })
    expect(result.stderr).toContain('Add this exact first line: <!-- wt-artifact-server: rich -->')
  })
  it('does not let a comment opener in script data hide the next script', async () => {
    expect(await command('<script type="application/json">{"s":"<!-- x"}</script><script>render()</script>'))
      .toMatchObject({ stdout: '', exitCode: 3 })
  })
  it('does not consume following scripts as the contents of title-bar', async () => {
    expect(await command('<title-bar>heading</title-bar><script>render()</script>')).toMatchObject({ stdout: '', exitCode: 3 })
  })
  it('checks .htm pages', async () => {
    expect(await command('<script>render()</script>', [], '.htm')).toMatchObject({ stdout: '', exitCode: 3 })
  })
  it('refuses protocol-relative script addresses', async () => {
    const result = await command('<!-- wt-artifact-server: interactive -->\n<script src="//host/x.js"></script>')
    expect(result).toMatchObject({ stdout: '', exitCode: 3 })
    expect(result.stderr).toContain('scripts with an absolute address')
  })
  it('checks the served target extension of an extensionless symlink', async () => {
    expect(await command('<script>render()</script>', [], '', { target: 'report.html' })).toMatchObject({ stdout: '', exitCode: 3 })
  })
  it('does not scan a non-HTML target behind an HTML symlink', async () => {
    expect(await command('<script>render()</script>', [], '.html', { target: 'report.txt' })).toMatchObject({ exitCode: 0 })
  })
  it('refuses a failed read and includes the system error code', async () => {
    const result = await command('', [], '.html', { readError: 'EACCES' })
    expect(result.read).toHaveBeenCalledOnce()
    expect(result).toMatchObject({ stdout: '', exitCode: 3 })
    expect(result.stderr).toContain('EACCES')
  })
})

describe('artifact links preserve permitted pages and explicit overrides', () => {
  it.each(['<!-- wt-artifact-server: rich -->\n<script>render()</script>',
    '<!-- wt-artifact-server: interactive -->\n<script src="./app.js"></script>', '<p>hello</p>',
    '<script type="application/json">{"x":1}</script>', '<!-- <script>render()</script> -->',
    '&lt;script&gt;render()&lt;/script&gt;', '<script-editor>hello</script-editor>',
    ...['style', 'textarea', 'title'].map((tag) => `<${tag}><script>render()</script></${tag}>`),
    '<!-- wt-artifact-server: interactive -->\n<button onclick="render()">render</button>',
    '<!-- wt-artifact-server: rich -->\n<button onclick="render()">render</button>'])('permits %s', async (source) => {
    expect(await command(source)).toMatchObject({ stdout: 'https://example.test/report\n', exitCode: 0 })
  })
  it.each(['.md', '.txt', '.js', '.svg'])('does not scan %s files as HTML', async (extension) => {
    expect(await command('<script>render()</script>', [], extension)).toMatchObject({ exitCode: 0 })
  })
  it('prints a locked page only with the override and retains remote/check behavior', async () => {
    const result = await command('<script>render()</script>', ['--allow-locked', '--remote', '--check'])
    expect(result).toMatchObject({ stdout: 'https://example.test/report\n', exitCode: 0, stderr: 'reachable\n' })
    expect(result.decision.artifactUrlResult).toHaveBeenCalledWith(expect.any(String), { remote: true, preferRemote: true })
    expect(result.probe).toHaveBeenCalledOnce()
  })
})
