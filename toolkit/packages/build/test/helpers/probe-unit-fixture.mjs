import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import path from 'node:path'
import { inProcessCli } from './in-process-cli.mjs'
import { memoryFiles } from './memory-files.mjs'

const entry = new URL('../../../../../plugin/bin/wt-lane-probe.mjs', import.meta.url)
export const probeProcesses = new Map()
export function fixtureProcess(cwd, paths = path) {
  const pid = 100 + probeProcesses.size
  const marker = `wt-lane-probe-fixture-${pid}`
  const child = Object.assign(new EventEmitter(), { pid, exitCode: null, signalCode: null,
    kill() { this.signalCode = 'SIGKILL'; probeProcesses.delete(pid); this.emit('exit') },
  })
  probeProcesses.set(pid, { cwd: paths.resolve(cwd), marker })
  return { child, marker }
}

export function probeResult(args, wrapper = false, overrides = {}) {
  const { paths = path, files = memoryFiles(paths), ...runtime } = overrides
  const patternIndex = args.indexOf('--pattern')
  const pattern = patternIndex < 0 ? 'opencode' : args[patternIndex + 1]
  const matches = [...probeProcesses].filter(([, value]) => value.marker === pattern)
  const execFileSync = (command, argv, options) => {
    assert.equal(JSON.stringify(options), '{"encoding":"utf8"}')
    if (command === 'pgrep') { assert.equal(JSON.stringify(argv), JSON.stringify(['-f', pattern])); return [...matches.map(([pid]) => pid), ...(wrapper ? [41, 7] : [])].join('\n') }
    assert.equal(command, 'ps')
    assert.equal(argv[0], '-o'); assert.equal(argv[2], '-p')
    const item = probeProcesses.get(Number(argv[3])) ?? (wrapper && ['41', '7'].includes(argv[3]) ? { cwd: '/fixture/wrapper' } : null); assert.ok(item)
    assert.ok(['ppid=', 'args='].includes(argv[1]))
    return argv[1] === 'ppid=' ? '1\n' : `node wt-lane-probe-fixture-${argv[3]}\n`
  }
  const result = inProcessCli(entry, { args, modules: {
    'node:child_process': { execFileSync }, 'node:fs': files, 'node:path': paths,
    './lib/cli-help.mjs': { handleHelpFlag() {} },
    './lib/host/procfs.mjs': { hostProcfs: { readWorkingDirectory(pid) {
      if (wrapper && [41, 7].includes(pid)) return '/fixture/wrapper'
      assert.ok(probeProcesses.has(pid)); return probeProcesses.get(pid).cwd
    } } },
    './lib/host/adapter.mjs': { hostAdapter: { readProcessRelationships: () => ({ status: 'known', processes: [{ pid: 41, parentPid: 7 }, { pid: 7, parentPid: 1 }] }) } },
    './lib/host/entry-guard.mjs': { isInvokedDirectly: () => true },
  }, globals: { Date: class extends Date { constructor(...values) { super(...(values.length ? values : [1_700_000_000_000])) } } }, ...runtime })
  return { exitCode: result.status, json: result.stdout ? JSON.parse(result.stdout) : {} }
}
