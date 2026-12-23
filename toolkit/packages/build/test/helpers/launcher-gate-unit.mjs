import assert from 'node:assert/strict'
import { virtualFixturePaths } from '../../../../test-support/fixture-paths.mjs'
import { inProcessCli } from './in-process-cli.mjs'
import { memoryFiles } from './memory-files.mjs'

function metadataReply(argv) {
  const responses = new Map([
    ['rev-parse --is-inside-work-tree', 'true\n'], ['rev-parse --short HEAD', 'abc1234\n'],
    ['symbolic-ref --quiet --short HEAD', 'fixture-branch\n'], ['status --porcelain --untracked-files=no', ''],
  ])
  const key = argv.slice(2).join(' ')
  assert.ok(responses.has(key), `unexpected Git arguments: ${key}`)
  return { status: 0, stdout: responses.get(key), stderr: '' }
}

export function launcherGateUnit(args, { env = { WT_LAUNCHER_AGENT: 'fixture', CLAUDE_CODE_SESSION_ID: 'session' }, status = 0, source, repository = false, routing, prepareFiles = () => {} } = {}) {
  const files = memoryFiles(), completed = [], calls = []
  prepareFiles(files)
  const runtimeEnv = { ...env }
  const result = inProcessCli(new URL('../../../../../plugin/bin/wt-run-gate.mjs', import.meta.url), {
    args, source, env: runtimeEnv, modules: {
      'node:fs': files, 'node:path': virtualFixturePaths,
      'node:child_process': { spawnSync(command, argv, options) {
        calls.push({ command, argv, options, env: { ...runtimeEnv } })
        assert.equal(options.shell, false); assert.equal(options.encoding, 'utf8')
        if (command === 'git') {
          assert.equal(argv[0], '-C'); assert.equal(argv[1], '/fixture')
          if (repository) return metadataReply(argv)
          assert.equal(JSON.stringify(argv), JSON.stringify(['-C', '/fixture', 'rev-parse', '--is-inside-work-tree']))
          return { status: 128, stdout: '', stderr: 'not a repository' }
        }
        assert.equal(command, 'fixture-command'); assert.equal(JSON.stringify(argv), '["argument"]')
        assert.equal(Object.hasOwn(options.env, 'WT_LAUNCHER_AGENT'), false)
        return { status, stdout: 'STATE=fixture\nCHILD_ID=none\n', stderr: '' }
      } },
      './lib/cli-help.mjs': { handleHelpFlag() {} },
      './lib/launcher-routing.mjs': routing ?? { publishLauncherCompletion(completion, captured) { completed.push({ completion, env: captured }) } },
      './lib/gate-evidence.mjs': {},
    }, globals: { Date: class extends Date { static now() { return 1000 } } },
  })
  return { ...result, files, completed, calls }
}
