// Real Bash errexit, pipefail and conditional execution are the dependency this workflow replay verifies.
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parse } from 'yaml'
import { afterEach, describe, expect, it } from 'vitest'

const root = resolve(import.meta.dirname, '../../../..')
const workflow = parse(readFileSync(join(root, '.github/workflows/cross-os.yml'), 'utf8'))
const socat = workflow.jobs.matrix.steps.find((step: { name?: string }) => /\bsocat\b/.test(step.name ?? ''))
const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function writeTool(dir: string, name: string, body: string) {
  writeFileSync(join(dir, name), `#!/bin/bash\n${body}\n`)
  chmodSync(join(dir, name), 0o755)
}

function runSocatBody(plan: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'cross-os-socat-'))
  dirs.push(dir)
  const log = join(dir, 'calls.log')
  writeFileSync(log, '')
  writeFileSync(join(dir, 'plan'), plan.join('\n') + '\n')
  writeTool(dir, 'timeout', `grace=0\nwhile [[ "$1" == -* ]]; do case "$1" in --kill-after=*) grace="\${1#--kill-after=}";; -k) shift; grace="$1";; esac; shift; done\necho "timeout $1 $grace" >> "${log}"\nshift\n"$@"\ns=$?\nif [[ -f "${dir}/hung" ]]; then rm -f "${dir}/hung"; exit 124; fi\nexit $s`)
  writeTool(dir, 'sudo', `echo "sudo $1" >> "${log}"\nexec "$@"`)
  writeTool(dir, 'sleep', `echo "sleep $1" >> "${log}"`)
  writeTool(dir, 'apt-get', `echo "apt-get $*" >> "${log}"\nr=$(head -n 1 "${dir}/plan"); tail -n +2 "${dir}/plan" > "${dir}/plan.next"; mv "${dir}/plan.next" "${dir}/plan"\ncase "$r" in ok) exit 0;; hang) touch "${dir}/hung"; exit 1;; *) exit 100;; esac`)
  const summary = join(dir, 'summary.md')
  writeFileSync(summary, '')
  const result = spawnSync('bash', ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', socat.run], {
    encoding: 'utf8', env: { PATH: `${dir}:/usr/bin:/bin`, GITHUB_STEP_SUMMARY: summary },
  })
  const calls = readFileSync(log, 'utf8').trim().split('\n').filter(Boolean)
  return { status: result.status, stdout: result.stdout, calls, summary: readFileSync(summary, 'utf8'), timeoutMinutes: Number(socat['timeout-minutes']) }
}

const installs = (calls: string[]) => calls.filter((call) => /^apt-get .*install/.test(call)).length
const updates = (calls: string[]) => calls.filter((call) => /^apt-get .*update/.test(call)).length
const bashAvailable = process.platform !== 'win32' && spawnSync('bash', ['--version'], { encoding: 'utf8' }).status === 0

describe('cross-os workflow Bash execution', () => {
  it.skipIf(!bashAvailable)('installs once and succeeds when the mirror answers (requires Bash)', () => {
    const run = runSocatBody(['ok'])
    expect(run.status).toBe(0)
    expect([installs(run.calls), updates(run.calls)]).toEqual([1, 0])
  })
  it.skipIf(!bashAvailable)('refreshes the index and retries a timed-out install (requires Bash)', () => {
    const run = runSocatBody(['hang', 'ok', 'ok'])
    expect(run.status).toBe(0)
    expect([installs(run.calls), updates(run.calls)]).toEqual([2, 1])
    expect(run.calls.filter((call) => call.startsWith('timeout ')).length).toBe(installs(run.calls) + updates(run.calls))
    const sudo = run.calls.filter((call) => call.startsWith('sudo '))
    expect(sudo.length).toBe(installs(run.calls) + updates(run.calls))
    expect(sudo.every((call) => call === 'sudo timeout'), sudo.join('; ')).toBe(true)
  })
})

describe('cross-os workflow Bash exhaustion', () => {
  it.skipIf(!bashAvailable)('warns and writes the summary within the step budget (requires Bash)', () => {
    const run = runSocatBody(['hang', 'hang', 'hang'])
    expect(run.status).not.toBe(0)
    expect(run.stdout).toMatch(/^::warning title=socat unavailable::.*lane-sandbox network cases.*skip with their named reason/m)
    expect(run.summary).toMatch(/socat unavailable/)
    const bounds = run.calls.filter((call) => call.startsWith('timeout ')).map((call) => call.split(' ').slice(1).map(Number))
    const sleeps = run.calls.filter((call) => call.startsWith('sleep ')).map((call) => Number(call.split(' ')[1]))
    expect(bounds.length).toBe(run.calls.filter((call) => call.startsWith('apt-get ')).length)
    expect(bounds.flat().every(Number.isFinite), JSON.stringify(bounds)).toBe(true)
    const worst = bounds.reduce((sum, [bound, grace]) => sum + bound! + grace!, 0) + sleeps.reduce((sum, value) => sum + value, 0)
    expect(worst).toBeLessThan(run.timeoutMinutes * 60)
  })
})
