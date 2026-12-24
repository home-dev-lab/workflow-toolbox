import { spawnSync, process, Date, realFilesPath } from './helpers/envelope-private-host.mjs'
import { pathModels } from './helpers/windows-path-model.js'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from './helpers/lot-two-memory.js'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
vi.mock('node:fs', async () => (await import('./helpers/lot-two-memory.js')).files)
// @ts-expect-error -- runtime .mjs helper intentionally has no declaration file.
import { applyItemTemplate, generateEachTasks, parseEachSource } from '../../../../plugin/bin/lib/opencode-envelope-tasks.mjs'

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const SCRIPT = join(REPO_ROOT, 'plugin/bin/wt-opencode-envelope.mjs')
const roots: string[] = []
const previousExtraEnv = process.env.WT_EXTERNAL_MODEL_ENV_ALLOW

// The in-process transport holds each wave until every task has entered. Its completion
// queue establishes overlap without a real child, busy wait, or wall-clock deadline.
beforeEach(() => {
  process.env.WT_LANE_SANDBOX = 'off'
  process.env.CLAUDE_CONFIG_DIR = makeRoot()
  delete process.env.WT_OPENCODE_ENVELOPE_ADMISSION
  process.env.WT_EXTERNAL_MODEL_ENV_ALLOW = 'WT_FAKE_CONCURRENCY_LOG,WT_FAKE_PROMPT_CAPTURE,WT_FAKE_MODEL_CAPTURE,WT_FAKE_EXIT_CODE,WT_FAKE_ANSWER'
})

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  if (previousExtraEnv === undefined) delete process.env.WT_EXTERNAL_MODEL_ENV_ALLOW
  else process.env.WT_EXTERNAL_MODEL_ENV_ALLOW = previousExtraEnv
})

function makeRoot() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'wt-opencode-envelope-each-'))
  roots.push(root)
  mkdirSync(join(root, 'config'))
  return root
}

it('allocates fixture state on the deterministic memory volume', () => {
  const root = makeRoot()
  expect(dirname(root)).toBe(resolve('/scratch'))
  expect(basename(root)).toMatch(/^wt-opencode-envelope-each-\d+$/)
})

// The CLI runs over real files: its paths keep the host's spelling (Windows CI received `/Users/RUNNER~1/…` for
// `C:\Users\RUNNER~1\…` when the fixture host resolved them on the virtual volume).
it.each(pathModels)('the fixture CLI keeps a real temp path spelled for $name', (model) => {
  const root = model.path.join(model.path.resolve('/Users/RUNNER~1/AppData/Local/Temp'), 'wt-opencode-envelope-each-1')
  expect(realFilesPath(model.path).resolve(root)).toBe(root)
  expect(realFilesPath(model.path).join(root, 'request.json')).toBe(`${root}${model.path.sep}request.json`)
})

function generated(items: unknown[], maxTasks: number | undefined = undefined) {
  return generateEachTasks({
    items,
    promptTemplate: 'Review {{item}}',
    idTemplate: 'item-{{item}}',
    maxTasks,
  })
}

function manifestPathFromStdout(stdout: string) {
  return /^MANIFEST: ([^\s]+)/m.exec(stdout)?.[1]
}

function portablePath(filePath: string) {
  return filePath.replace(/\\/g, '/')
}

function envelopeFailure(root: string, result: ReturnType<typeof spawnSync>, startedAt: number) {
  const fixture = (name: string) => {
    const file = join(root, name)
    return existsSync(file) ? readFileSync(file, 'utf8') : '<missing>'
  }
  return [
    `status=${String(result.status)}`,
    `signal=${String(result.signal)}`,
    `stdout=${JSON.stringify(String(result.stdout ?? ''))}`,
    `stderr=${JSON.stringify(String(result.stderr ?? ''))}`,
    `elapsed=${Date.now() - startedAt}ms`,
    `ran.txt=${JSON.stringify(fixture('ran.txt'))}`,
    `argv.json=${JSON.stringify(fixture('argv.json'))}`,
  ].join(' ')
}

function clearFixtureTrace(root: string) {
  rmSync(join(root, 'ran.txt'), { force: true })
  rmSync(join(root, 'argv.json'), { force: true })
}

function installFakeOpencode(root: string) {
  const bin = join(root, 'opencode')
  writeFileSync(bin, 'in-process transport fixture\n')
  chmodSync(bin, 0o755)
}

describe('wt-opencode-envelope generated task sources', () => {
  it('the same rule generates 3 tasks from a 3-element JSON array', () => {
    const result = generated(parseEachSource('["a","b","c"]', 'json'))
    expect(result.sourceCount).toBe(3)
    expect(result.tasks).toHaveLength(3)
  })

  it('the same rule generates 200 tasks from source data without CLI calls', () => {
    const source = JSON.stringify(Array.from({ length: 200 }, (_, index) => `value-${index}`))
    const result = generated(parseEachSource(source, 'json'))
    expect(result.sourceCount).toBe(200)
    expect(result.tasks).toHaveLength(200)
  })

  it('an empty source generates zero tasks rather than one empty task', () => {
    const result = generated(parseEachSource('[]', 'json'))
    expect(result.sourceCount).toBe(0)
    expect(result.tasks).toHaveLength(0)
  })

  it('a source past an explicit bound is REFUSED, never truncated', () => {
    // Truncation loses calls that are never made and findings that never exist, with no
    // counterweight — the batch is bounded by --concurrency, never by the task count.
    expect(() => generated(['a', 'b', 'c', 'd'], 3)).toThrow(/Refusing to truncate/)
  })

  it('with no bound, every source item becomes a task however many there are', () => {
    const result = generated(Array.from({ length: 1000 }, (_, i) => `item-${i}`))
    expect(result.tasks).toHaveLength(1000)
    expect(result.dropped).toBe(0)
  })

  it('--each-lines skips blank lines instead of generating empty tasks', () => {
    expect(parseEachSource('first\n\n  \nsecond\n', 'lines')).toEqual(['first', 'second'])
  })

  it('substitutes the whole string element', () => {
    expect(applyItemTemplate('Ask about {{item}}.', 'alpha')).toBe('Ask about alpha.')
  })

  it('substitutes object fields, including dotted paths', () => {
    const item = { id: 'A-7', details: { question: 'why?' } }
    expect(applyItemTemplate('{{item.id}}: {{item.details.question}}', item)).toBe('A-7: why?')
  })

  it('help documents explicit source modes and numeric default cap', () => {
    const result = spawnSync(process.execPath, [SCRIPT, '--help'], { encoding: 'utf8' })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('--each-json <path>')
    expect(result.stdout).toContain('--each-lines <path>')
    expect(result.stdout).toContain('--max-tasks <n>')
    expect(result.stdout).toContain('Default: NO BOUND')
    expect(result.stdout).toContain('--concurrency <n>')
    expect(result.stdout).toContain('Default: 16')
    expect(result.stdout).toContain('--reduce <manifest-path>')
    expect(result.stdout).toContain('--max-reduce-chars <n>')
    expect(result.stdout).toContain('Default: 131072')
  })

  it('empty generated source writes a zero-task nothing_to_do manifest without invoking opencode', () => {
    const root = makeRoot()
    const source = join(root, 'items.json')
    const manifestPath = join(root, 'manifest.json')
    writeFileSync(source, '[]\n')
    const result = spawnSync(process.execPath, [
      SCRIPT,
      '--each-json', source,
      '--prompt-template', 'Review {{item}}',
      '--id-template', 'item-{{item}}',
      '--dir', root,
      '--manifest', manifestPath,
    ], { encoding: 'utf8', env: { ...process.env, PATH: '' } })

    expect(result.status, result.stderr).toBe(0)
    const outputManifest = manifestPathFromStdout(result.stdout)
     expect(portablePath(outputManifest!)).toMatch(/^.*\/wt-envelope\/[^/]+\/envelope\.manifest\.json$/)
    const manifest = JSON.parse(readFileSync(outputManifest!, 'utf8'))
    expect(manifest).toMatchObject({ status: 'nothing_to_do', nothingToDo: true, total: 0, dropped: 0, tasks: [] })
  })

  it('prints one MANIFEST line with a JSON-encoded ANSWER only for one successful task and records its requested model', () => {
    const root = makeRoot()
    const workdir = join(root, 'workdir')
    mkdirSync(workdir)
    installFakeOpencode(root)
    const tasks = join(root, 'tasks.json')
    const manifestPath = join(root, 'manifest.json')
    const modelCapture = join(root, 'model.txt')
    writeFileSync(tasks, JSON.stringify([{ id: 'only', prompt: 'answer this' }]))
    const env = {
      ...process.env,
      PATH: `${root}${delimiter}${process.env.PATH ?? ''}`,
       XDG_STATE_HOME: root, CLAUDE_CONFIG_DIR: join(root, 'config'),
      WT_FAKE_ANSWER: 'line one\n"line two"',
      WT_FAKE_MODEL_CAPTURE: modelCapture,
    }
    clearFixtureTrace(root)
    const startedAt = Date.now()
    const result = spawnSync(process.execPath, [
      SCRIPT, tasks, '--dir', workdir, '--model', 'nonexistent/provider-model', '--manifest', manifestPath,
    ], { encoding: 'utf8', env })
    const details = envelopeFailure(root, result, startedAt)

    expect(result.status, details).toBe(0)
    const outputManifest = manifestPathFromStdout(result.stdout)
    expect(portablePath(outputManifest!), details).toMatch(/\/envelope\.manifest\.json$/)
    expect(result.stdout, details).toBe(`MANIFEST: ${outputManifest} ANSWER: ${JSON.stringify('line one\n"line two"')}\n`)
    expect(readFileSync(modelCapture, 'utf8')).toBe('nonexistent/provider-model')
    expect(JSON.parse(readFileSync(outputManifest!, 'utf8')).tasks[0]).toMatchObject({
      status: 'answer', requestedModel: 'nonexistent/provider-model', model: 'nonexistent/provider-model',
    })

    writeFileSync(tasks, JSON.stringify([{ id: 'one', prompt: 'first' }, { id: 'two', prompt: 'second' }]))
    clearFixtureTrace(root)
    const batchStartedAt = Date.now()
    const batch = spawnSync(process.execPath, [SCRIPT, tasks, '--dir', workdir, '--manifest', manifestPath], { encoding: 'utf8', env })
    const batchDetails = envelopeFailure(root, batch, batchStartedAt)
    expect(batch.status, batchDetails).toBe(0)
    expect(batch.stdout, batchDetails).toBe(`MANIFEST: ${manifestPathFromStdout(batch.stdout)}\n`)

    writeFileSync(tasks, JSON.stringify([{ id: 'failed', prompt: 'fail this' }]))
    clearFixtureTrace(root)
    const failedStartedAt = Date.now()
    const failed = spawnSync(process.execPath, [SCRIPT, tasks, '--dir', workdir, '--model', 'does-not-exist', '--manifest', manifestPath], {
      encoding: 'utf8', env: { ...env, WT_FAKE_EXIT_CODE: '1' },
    })
    const failedDetails = envelopeFailure(root, failed, failedStartedAt)
    expect(failed.status, failedDetails).toBe(0)
    const failedManifest = manifestPathFromStdout(failed.stdout)
    expect(failed.stdout, failedDetails).toBe(`MANIFEST: ${failedManifest} ERROR: ${JSON.stringify('opencode exited 1 (model does-not-exist)')}\n`)
    expect(JSON.parse(readFileSync(failedManifest!, 'utf8')).tasks[0]).toMatchObject({
      status: 'error', requestedModel: 'does-not-exist', model: 'does-not-exist', reason: expect.stringContaining('does-not-exist'),
    })
  })

  it('writes every inline and generated invocation beneath a fresh workdir envelope', () => {
    const root = makeRoot()
    const workdir = join(root, 'workdir')
    const sourceDir = join(root, 'source')
    mkdirSync(workdir)
    mkdirSync(sourceDir)
    installFakeOpencode(root)
    const generatedSource = join(sourceDir, 'items.json')
    const inlineSource = join(sourceDir, 'tasks.json')
    writeFileSync(generatedSource, '["one"]\n')
    writeFileSync(inlineSource, JSON.stringify([{ id: 'inline', prompt: 'answer inline' }]))
    const env = { ...process.env, PATH: `${root}${delimiter}${process.env.PATH ?? ''}`, XDG_STATE_HOME: root, CLAUDE_CONFIG_DIR: join(root, 'config') }
    const runEach = () => {
      clearFixtureTrace(root)
      const startedAt = Date.now()
      const result = spawnSync(process.execPath, [
        SCRIPT, '--each-json', generatedSource, '--prompt-template', 'Answer {{item}}', '--id-template', '{{item}}', '--dir', workdir,
      ], { encoding: 'utf8', env })
      return { result, details: envelopeFailure(root, result, startedAt) }
    }

    const first = runEach()
    const second = runEach()
    clearFixtureTrace(root)
    const inlineStartedAt = Date.now()
    const inline = spawnSync(process.execPath, [SCRIPT, inlineSource, '--dir', workdir], { encoding: 'utf8', env })
    const inlineDetails = envelopeFailure(root, inline, inlineStartedAt)
    expect(first.result.status, first.details).toBe(0)
    expect(second.result.status, second.details).toBe(0)
    expect(inline.status, inlineDetails).toBe(0)
    const manifests = [first.result, second.result, inline].map((run) => manifestPathFromStdout(run.stdout))
    expect(manifests.every((manifest) => typeof manifest === 'string'), `${first.details}\n${second.details}\n${inlineDetails}`).toBe(true)
    expect(new Set(manifests).size).toBe(3)
    for (const manifestPath of manifests) {
       expect(portablePath(manifestPath!)).toMatch(new RegExp(`^${portablePath(root)}/wt-envelope/[^/]+/envelope\\.manifest\\.json$`))
       const manifest = JSON.parse(readFileSync(manifestPath!, 'utf8'))
       expect(manifest.outDir).toBe(join(root, 'wt-envelope', basename(dirname(manifestPath!))))
       expect(portablePath(manifest.tasks[0].answerFile)).toMatch(new RegExp(`^${portablePath(root)}/wt-envelope/`))
       expect(portablePath(manifest.tasks[0].answerFile.replace(/\.answer\.txt$/, '.task.md'))).toMatch(new RegExp(`^${portablePath(root)}/wt-envelope/`))
    }
    expect(manifests[2]).not.toContain(sourceDir)
  })

  it('leaves an opencode git working directory clean', () => {
    const root = makeRoot()
    const repo = join(root, 'repo')
    mkdirSync(repo)
    spawnSync('git', ['init', '--quiet', repo], { encoding: 'utf8' })
    installFakeOpencode(root)
    const tasks = join(root, 'tasks.json')
    writeFileSync(tasks, JSON.stringify([{ id: 'clean', prompt: 'answer' }]))
    const result = spawnSync(process.execPath, [SCRIPT, tasks, '--dir', repo], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${root}${delimiter}${process.env.PATH ?? ''}`, XDG_STATE_HOME: root, CLAUDE_CONFIG_DIR: join(root, 'config') },
    })

    expect(result.status).toBe(0)
    const manifestPath = manifestPathFromStdout(result.stdout)
    expect(manifestPath).not.toContain(repo)
    expect(spawnSync('git', ['-C', repo, 'status', '--porcelain'], { encoding: 'utf8' }).stdout).toBe('')
  })


  it('10 tasks at --concurrency 8 run as a batch of 8 then a batch of 2', () => {
    // The batch bounds how many run AT ONCE; the remainder runs in a later batch rather than
    // being dropped. Each fake call appends enter/leave around a busy wait, so the peak overlap
    // read back from the log is the real observed concurrency.
    const root = makeRoot()
    const workdir = join(root, 'workdir')
    mkdirSync(workdir)
    installFakeOpencode(root)
    const source = join(root, 'items.json')
    const manifestPath = join(root, 'manifest.json')
    const concurrencyLog = join(root, 'concurrency.log')
    writeFileSync(source, JSON.stringify(Array.from({ length: 10 }, (_, i) => `q${i}`)) + '\n')

    const result = spawnSync(process.execPath, [
      SCRIPT,
      '--each-json', source,
      '--prompt-template', 'Answer {{item}}',
      '--id-template', '{{item}}',
      '--concurrency', '8',
      '--dir', workdir,
      '--manifest', manifestPath,
    ], {
      encoding: 'utf8',
       env: { ...process.env, PATH: `${root}${delimiter}${process.env.PATH ?? ''}`, XDG_STATE_HOME: root, CLAUDE_CONFIG_DIR: join(root, 'config'), WT_FAKE_CONCURRENCY_LOG: concurrencyLog },
    })

    expect(result.status).toBe(0)

    // every task ran — nothing truncated
    const manifest = JSON.parse(readFileSync(manifestPathFromStdout(result.stdout)!, 'utf8'))
    expect(manifest.total).toBe(10)
    expect(manifest.dropped).toBe(0)
    expect(manifest.tasks).toHaveLength(10)

    // peak overlap never exceeded the batch size, and the work really did overlap
    const events = readFileSync(concurrencyLog, 'utf8').split('\n').filter(Boolean)
    expect(events.filter((e) => e === 'enter')).toHaveLength(10)
    let live = 0
    let peak = 0
    for (const e of events) {
      live += e === 'enter' ? 1 : -1
      if (live > peak) peak = live
    }
    expect(peak).toBeLessThanOrEqual(8)
    expect(peak).toBeGreaterThan(1)
  })

  it('an execution whose source exceeds --max-tasks fails loudly and runs nothing', () => {
    const root = makeRoot()
    const workdir = join(root, 'workdir')
    mkdirSync(workdir)
    installFakeOpencode(root)
    const source = join(root, 'items.json')
    const manifestPath = join(root, 'manifest.json')
    writeFileSync(source, '["a","b","c","d"]\n')
    const result = spawnSync(process.execPath, [
      SCRIPT,
      '--each-json', source,
      '--prompt-template', 'Review {{item}}',
      '--id-template', 'item-{{item}}',
      '--max-tasks', '2',
      '--dir', workdir,
      '--manifest', manifestPath,
    ], { encoding: 'utf8', env: { ...process.env, PATH: `${root}${delimiter}${process.env.PATH ?? ''}`, XDG_STATE_HOME: root, CLAUDE_CONFIG_DIR: join(root, 'config') } })

    // The script's contract is exactly one line on STDOUT; an invalid source surfaces there
    // as OPENCODE_ERROR, never on stderr.
    expect(result.status).toBe(2)
    expect(result.stdout).toContain('Refusing to truncate')
    expect(result.stdout).toContain('4 items')
  })

  it('reduces successful answers into one external call and names failed tasks in its manifest', () => {
    const root = makeRoot()
    const workdir = join(root, 'workdir')
    mkdirSync(workdir)
    installFakeOpencode(root)
    const firstAnswer = join(root, 'first.answer.txt')
    writeFileSync(firstAnswer, 'first result')
    const sourceManifest = join(root, 'fan-out.manifest.json')
    writeFileSync(sourceManifest, JSON.stringify({
      tasks: [
        { id: 'first', status: 'answer', exitStatus: 0, answerFile: firstAnswer },
        { id: 'broken', status: 'error', exitStatus: 1, reason: 'opencode exited 1' },
      ],
    }))
    const manifestPath = join(root, 'reduce.manifest.json')
    const promptCapture = join(root, 'reduce-prompt.txt')
    clearFixtureTrace(root)
    const startedAt = Date.now()
    const result = spawnSync(process.execPath, [
      SCRIPT, '--reduce', sourceManifest, '--reduce-prompt', 'Synthesize:\n{{answers}}',
      '--dir', workdir, '--manifest', manifestPath,
    ], { encoding: 'utf8', env: { ...process.env, PATH: `${root}${delimiter}${process.env.PATH ?? ''}`, XDG_STATE_HOME: root, CLAUDE_CONFIG_DIR: join(root, 'config'), WT_FAKE_PROMPT_CAPTURE: promptCapture } })
    const details = envelopeFailure(root, result, startedAt)

    expect(result.status, details).toBe(0)
    expect(result.stdout, details).toBe(`MANIFEST: ${manifestPathFromStdout(result.stdout)}\n`)
    expect(readFileSync(promptCapture, 'utf8')).toBe('Synthesize:\n--- BEGIN ANSWER id=first exitStatus=0 ---\nfirst result\n--- END ANSWER id=first ---')
    const manifest = JSON.parse(readFileSync(manifestPathFromStdout(result.stdout)!, 'utf8'))
    expect(manifest, result.stderr).toMatchObject({ total: 1, answered: 1, errored: 0, skippedFailedTaskIds: ['broken'] })
    expect(manifest.tasks[0]).toMatchObject({ status: 'answer', exitStatus: 0 })
    // the id is derived from the source manifest, so it is a stable prefix plus a digest
    expect(manifest.tasks[0].id).toMatch(/^reduce-[0-9a-f]{8}$/)
  })

  it('renders an answer containing dollar substitution patterns verbatim', () => {
    // ⚠ A string replacement makes JS interpret `$&`, `$1` and `$$` in the REPLACEMENT.
    // Measured 2026-08-18 before this lock existed: an answer reading `use $& to repeat`
    // rendered as `use {{answers}} to repeat` — the placeholder re-inserted into the prompt,
    // silently. An external model discussing a regex or a shell command produces exactly this.
    const root = makeRoot()
    const workdir = join(root, 'workdir')
    mkdirSync(workdir)
    installFakeOpencode(root)
    const dollarAnswer = join(root, 'dollar.answer.txt')
    const literal = 'use $& to repeat the match, $1 for group one, $$ for a literal dollar'
    writeFileSync(dollarAnswer, literal)
    const sourceManifest = join(root, 'fan-out.manifest.json')
    writeFileSync(sourceManifest, JSON.stringify({
      tasks: [{ id: 'dollars', status: 'answer', exitStatus: 0, answerFile: dollarAnswer }],
    }))
    const manifestPath = join(root, 'reduce.manifest.json')
    const promptCapture = join(root, 'reduce-prompt.txt')
    const result = spawnSync(process.execPath, [
      SCRIPT, '--reduce', sourceManifest, '--reduce-prompt', 'Synthesize:\n{{answers}}',
      '--dir', workdir, '--manifest', manifestPath,
    ], { encoding: 'utf8', env: { ...process.env, PATH: `${root}${delimiter}${process.env.PATH ?? ''}`, XDG_STATE_HOME: root, CLAUDE_CONFIG_DIR: join(root, 'config'), WT_FAKE_PROMPT_CAPTURE: promptCapture } })

    expect(result.status).toBe(0)
    const rendered = readFileSync(promptCapture, 'utf8')
    expect(rendered).toContain(literal)
    expect(rendered).not.toContain('{{answers}}')
  })

  it('two reduces over one directory do not overwrite each other', () => {
    // ⚠ The failure this locks is SILENT: with a fixed id both reduces wrote
    // <dir>/reduce.answer.txt, the second overwrote the first, and the first manifest still
    // reported `answered: 1, errored: 0` while naming a file holding the OTHER question's
    // answer. Measured 2026-08-18 on a real nested run — a shape this mode supports, since a
    // reduce manifest satisfies --reduce's own input contract.
    const root = makeRoot()
    const workdir = join(root, 'workdir')
    mkdirSync(workdir)
    installFakeOpencode(root)
    const answerA = join(root, 'a.answer.txt')
    const answerB = join(root, 'b.answer.txt')
    writeFileSync(answerA, 'alpha')
    writeFileSync(answerB, 'beta')
    const sourceA = join(root, 'fan-a.manifest.json')
    const sourceB = join(root, 'fan-b.manifest.json')
    writeFileSync(sourceA, JSON.stringify({ tasks: [{ id: 'a', status: 'answer', exitStatus: 0, answerFile: answerA }] }))
    writeFileSync(sourceB, JSON.stringify({ tasks: [{ id: 'b', status: 'answer', exitStatus: 0, answerFile: answerB }] }))
    const env = { ...process.env, PATH: `${root}${delimiter}${process.env.PATH ?? ''}`, XDG_STATE_HOME: root, CLAUDE_CONFIG_DIR: join(root, 'config') }
    const run = (source: string, manifest: string) => {
      clearFixtureTrace(root)
      const startedAt = Date.now()
      const result = spawnSync(process.execPath, [
        SCRIPT, '--reduce', source, '--reduce-prompt', 'Synthesize:\n{{answers}}',
        '--dir', workdir, '--manifest', manifest,
      ], { encoding: 'utf8', env })
      return { result, details: envelopeFailure(root, result, startedAt) }
    }

    const manifestA = join(root, 'reduce-a.manifest.json')
    const manifestB = join(root, 'reduce-b.manifest.json')
    const runA = run(sourceA, manifestA)
    const runB = run(sourceB, manifestB)
    expect(runA.result.status, runA.details).toBe(0)
    expect(runB.result.status, runB.details).toBe(0)

    const fileA = JSON.parse(readFileSync(manifestPathFromStdout(runA.result.stdout)!, 'utf8')).tasks[0].answerFile
    const fileB = JSON.parse(readFileSync(manifestPathFromStdout(runB.result.stdout)!, 'utf8')).tasks[0].answerFile
    expect(fileA).not.toBe(fileB)
    // and the first answer must still exist after the second run
    expect(existsSync(fileA)).toBe(true)
  })

  it('refuses a reduce template without the literal {{answers}} placeholder', () => {
    const root = makeRoot()
    const workdir = join(root, 'workdir')
    mkdirSync(workdir)
    const sourceManifest = join(root, 'fan-out.manifest.json')
    writeFileSync(sourceManifest, JSON.stringify({ tasks: [] }))
    const result = spawnSync(process.execPath, [
      SCRIPT, '--reduce', sourceManifest, '--reduce-prompt', 'No answers go here', '--dir', workdir,
    ], { encoding: 'utf8', env: { ...process.env, PATH: '' } })

    expect(result.status).toBe(2)
    expect(result.stdout).toContain('reduce prompt template must contain {{answers}}')
  })

  it('refuses a reduce template with more than one literal {{answers}} placeholder', () => {
    const root = makeRoot()
    const workdir = join(root, 'workdir')
    mkdirSync(workdir)
    const sourceManifest = join(root, 'fan-out.manifest.json')
    writeFileSync(sourceManifest, JSON.stringify({ tasks: [] }))
    const result = spawnSync(process.execPath, [
      SCRIPT, '--reduce', sourceManifest, '--reduce-prompt', '{{answers}} again {{answers}}', '--dir', workdir,
    ], { encoding: 'utf8', env: { ...process.env, PATH: '' } })

    expect(result.status).toBe(2)
    expect(result.stdout).toContain('reduce prompt template must contain exactly one {{answers}}')
  })

  it('empty reduce input makes zero calls and records its stated reason', () => {
    const root = makeRoot()
    const workdir = join(root, 'workdir')
    mkdirSync(workdir)
    installFakeOpencode(root)
    const sourceManifest = join(root, 'fan-out.manifest.json')
    const manifestPath = join(root, 'reduce.manifest.json')
    const promptCapture = join(root, 'reduce-prompt.txt')
    writeFileSync(sourceManifest, JSON.stringify({ tasks: [] }))
    const result = spawnSync(process.execPath, [
      SCRIPT, '--reduce', sourceManifest, '--reduce-prompt', '{{answers}}', '--dir', workdir, '--manifest', manifestPath,
    ], { encoding: 'utf8', env: { ...process.env, PATH: `${root}${delimiter}${process.env.PATH ?? ''}`, XDG_STATE_HOME: root, CLAUDE_CONFIG_DIR: join(root, 'config'), WT_FAKE_PROMPT_CAPTURE: promptCapture } })

    expect(result.status).toBe(0)
    const outputManifest = manifestPathFromStdout(result.stdout)
    expect(result.stdout).toBe(`MANIFEST: ${outputManifest} (nothing_to_do: no usable answers in source manifest)\n`)
    expect(existsSync(promptCapture)).toBe(false)
    expect(JSON.parse(readFileSync(outputManifest!, 'utf8'))).toMatchObject({ status: 'nothing_to_do', reason: 'no usable answers in source manifest', total: 0 })
  })

  it('caps reduce input by its literal numeric character limit and logs dropped answer ids', () => {
    const root = makeRoot()
    const workdir = join(root, 'workdir')
    mkdirSync(workdir)
    installFakeOpencode(root)
    const firstAnswer = join(root, 'first.answer.txt')
    const secondAnswer = join(root, 'second.answer.txt')
    writeFileSync(firstAnswer, 'one')
    writeFileSync(secondAnswer, 'two')
    const sourceManifest = join(root, 'fan-out.manifest.json')
    const manifestPath = join(root, 'reduce.manifest.json')
    writeFileSync(sourceManifest, JSON.stringify({ tasks: [
      { id: 'first', status: 'answer', exitStatus: 0, answerFile: firstAnswer },
      { id: 'second', status: 'answer', exitStatus: 0, answerFile: secondAnswer },
    ] }))
    const result = spawnSync(process.execPath, [
      SCRIPT, '--reduce', sourceManifest, '--reduce-prompt', '{{answers}}', '--max-reduce-chars', '90',
      '--dir', workdir, '--manifest', manifestPath,
    ], { encoding: 'utf8', env: { ...process.env, PATH: `${root}${delimiter}${process.env.PATH ?? ''}`, XDG_STATE_HOME: root, CLAUDE_CONFIG_DIR: join(root, 'config') } })

    expect(result.status).toBe(0)
    expect(result.stderr).toContain('dropped 1 answers because --max-reduce-chars=90: second')
    expect(JSON.parse(readFileSync(manifestPathFromStdout(result.stdout)!, 'utf8'))).toMatchObject({ maxReduceChars: 90, cappedAnswerIds: ['second'], total: 1 })
  })
})

// Runs 10 generated tasks at --concurrency 8 through the barrier fake and reads back
// the manifest and the enter/leave log. Kept outside the describe above so the older
// test's function body stays unchanged for the quality ratchet.
function runTenAtConcurrencyEight() {
  const root = makeRoot()
  const workdir = join(root, 'workdir')
  mkdirSync(workdir)
  installFakeOpencode(root)
  const source = join(root, 'items.json')
  const concurrencyLog = join(root, 'concurrency.log')
  writeFileSync(source, JSON.stringify(Array.from({ length: 10 }, (_, i) => `q${i}`)) + '\n')
  const result = spawnSync(process.execPath, [SCRIPT, '--each-json', source, '--prompt-template', 'Answer {{item}}',
    '--id-template', '{{item}}', '--concurrency', '8', '--dir', workdir, '--manifest', join(root, 'manifest.json')], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${root}${delimiter}${process.env.PATH ?? ''}`, XDG_STATE_HOME: root, CLAUDE_CONFIG_DIR: join(root, 'config'), WT_FAKE_CONCURRENCY_LOG: concurrencyLog },
  })
  const events = readFileSync(concurrencyLog, 'utf8').split('\n').filter(Boolean)
  return { result, events, manifest: JSON.parse(readFileSync(manifestPathFromStdout(result.stdout)!, 'utf8')) }
}

describe('wt-opencode-envelope concurrency batches under the start barrier', () => {
  it('10 tasks at --concurrency 8 run as exactly a batch of 8 then a batch of 2, none dropped', () => {
    // A start barrier holds the first eight calls, then the last two, so scheduler delays
    // cannot turn genuinely concurrent calls into disjoint samples.
    const { result, events, manifest } = runTenAtConcurrencyEight()
    expect(result.status).toBe(0)
    expect(manifest.total).toBe(10)
    expect(manifest.dropped).toBe(0)
    expect(manifest.tasks).toHaveLength(10)
    expect(manifest.tasks.map((task: { status: string }) => task.status)).toEqual(Array(10).fill('answer'))
    expect(events.filter((e) => e === 'enter')).toHaveLength(10)
    expect(events.filter((e) => e === 'leave')).toHaveLength(10)
    let live = 0
    let peak = 0
    for (const e of events) {
      live += e === 'enter' ? 1 : -1
      expect(live).toBeGreaterThanOrEqual(0)
      if (live > peak) peak = live
    }
    expect(peak).toBeLessThanOrEqual(8)
    expect(peak).toBe(8)
    expect(live).toBe(0)
  })
})

describe('envelope in-process transport evidence', () => {
  it.each([undefined, '', 'chosen-output'])('keeps the output override default for %j', (value) => {
    const root = makeRoot()
    const source = join(root, 'items.json')
    writeFileSync(source, '[]')
    const env = { HOME: root, XDG_STATE_HOME: root, WT_ENVELOPE_WORKDIR: value ? join(root, value) : value }
    const result = spawnSync(process.execPath, [SCRIPT, '--each-json', source,
      '--prompt-template', '{{item}}', '--id-template', '{{item}}', '--dir', root], { encoding: 'utf8', env })
    expect(result.status, result.stdout).toBe(0)
    const manifest = manifestPathFromStdout(result.stdout)!
    if (value) expect(manifest).toBe(join(root, 'chosen-output', 'envelope.manifest.json'))
    else expect(dirname(dirname(manifest))).toBe(join(root, 'wt-envelope'))
  })

  it.each([undefined, ''])('uses the isolated HOME fallback for empty XDG state %j', (value) => {
    const root = makeRoot()
    const source = join(root, 'items.json')
    writeFileSync(source, '[]')
    const result = spawnSync(process.execPath, [SCRIPT, '--each-json', source,
      '--prompt-template', '{{item}}', '--id-template', '{{item}}', '--dir', root], {
      encoding: 'utf8', env: { HOME: root, XDG_STATE_HOME: value },
    })
    expect(result.status, result.stdout).toBe(0)
    expect(dirname(dirname(manifestPathFromStdout(result.stdout)!))).toBe(join(root, '.local', 'state', 'wt-envelope'))
  })
})

describe('envelope recorded model call', () => {
  it.each([undefined, '7'])('records elapsed time and exact argv for model status %j', (exit) => {
    const root = makeRoot(), source = join(root, 'tasks.json')
    writeFileSync(source, JSON.stringify([{ id: 'only', prompt: 'render é' }]))
    const result = spawnSync(process.execPath, [SCRIPT, source, '--dir', root, '--model', 'fixture/chosen'], {
      encoding: 'utf8', env: { XDG_STATE_HOME: root, WT_FAKE_ANSWER: 'é\nanswer', WT_FAKE_EXIT_CODE: exit },
    })
    expect(result.status, result.stdout).toBe(0)
    const manifest = JSON.parse(readFileSync(manifestPathFromStdout(result.stdout)!, 'utf8'))
    const task = manifest.tasks[0]
    expect(task.durationMs).toBe(17)
    expect(task.exitStatus).toBe(exit ? 7 : 0)
    if (exit) expect(task.reason).toBe('opencode exited 7 (model fixture/chosen)')
    else expect(readFileSync(task.answerFile, 'utf8')).toBe('é\nanswer')
    expect(JSON.parse(readFileSync(join(root, 'argv.json'), 'utf8'))).toEqual([
      'run', 'Follow the instructions in the attached file and output ONLY what it asks for. Do not add commentary.',
      '--agent', 'plan', '--model', 'fixture/chosen', '--auto', '--dir', root, '--format', 'json',
      '-f', join(manifest.outDir, readdirRequest(manifest.outDir), '0-only.task.md'),
    ])
  })
})

function readdirRequest(out: string) {
  return readdirSync(out).find((name) => name.startsWith('requests-'))!
}

it('refuses application reads outside the owned fixture root', () => {
  const root = makeRoot()
  const result = spawnSync(process.execPath, [SCRIPT, '--each-json', join(dirname(root), 'outside-items.json'),
    '--prompt-template', '{{item}}', '--id-template', '{{item}}', '--dir', root], {
    encoding: 'utf8', env: { HOME: root, XDG_STATE_HOME: root },
  })
  expect(result.status).toBe(2)
  expect(result.stdout).toContain('application IO outside fixture root')
})
