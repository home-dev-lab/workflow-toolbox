// wt-observe-orientation.integration.test.ts — the one real launch of the shipped `wt-observe`:
// the command file is started as a host starts it, on a checkout made by the real git, and it
// starts a real server. The answers themselves are locked in the unit file.
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it } from 'vitest'

const repo = fileURLToPath(new URL('../../../..', import.meta.url))
const cli = join(repo, 'plugin/bin/wt-observe.mjs')
// The specifier is a value because the shipped helper carries no type declarations.
const dependencyHelper: string = new URL('../../../../plugin/bin/lib/host/fixture-dependencies.mjs', import.meta.url).href
const { linkFixtureDependency } = await import(dependencyHelper) as {
  linkFixtureDependency: (directory: string, name: string, resolveTarget: () => string) => void
}
let root: string
let port: number

// Port 0 cannot stand for "any port" here: the launcher first asks whether the port answers, and
// Windows and macOS do not refuse a connection to port 0 the way Linux does.
async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port: free } = server.address() as AddressInfo
  await new Promise((resolve) => server.close(resolve))
  return free
}

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}

function git(...args: string[]): void {
  execFileSync('git', ['-C', root, ...args], { stdio: 'ignore' })
}

function run(...args: string[]) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd: repo,
    encoding: 'utf8',
    env: {
      ...process.env,
      DWT_OBSERVE_ROOT: root,
      OBSERVE_UI_SERVER_PORT: String(port),
      XDG_STATE_HOME: join(root, 'state'),
      XDG_CONFIG_HOME: join(root, 'config'),
      HOME: join(root, 'home'),
      USERPROFILE: join(root, 'home'),
    },
  })
}

beforeEach(async () => {
  port = await freePort()
  root = mkdtempSync(join(tmpdir(), 'wt-observe-orientation-real-'))
  write(join(root, 'package.json'), '{}\n')
  write(join(root, 'apps/observe-ui/package.json'), '{"name":"@workflow-toolbox/observe-ui"}\n')
  write(join(root, 'apps/observe-ui/dist/assets/index-selftest.js'), 'selftest\n')
  linkFixtureDependency(join(root, 'node_modules'), 'tsx', () => dirname(createRequire(join(repo, 'toolkit/package.json')).resolve('tsx/package.json')))
  write(join(root, 'apps/observe-ui/server/dev-api.ts'), [
    "const http = require('node:http')",
    'const port = Number(process.env.OBSERVE_UI_SERVER_PORT)',
    "const server = http.createServer((_, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ app: 'observe-ui', pid: process.pid, port: server.address().port, configDir: process.env.CLAUDE_CONFIG_DIR, startedAt: new Date().toISOString() })) })",
    "server.listen(port, '127.0.0.1', () => console.log(`[observe-ui] app + run discovery on http://127.0.0.1:${server.address().port}`))",
  ].join('\n'))
  git('init', '-b', 'main')
  git('add', '.')
  git('-c', 'user.name=selftest', '-c', 'user.email=selftest@example.invalid', 'commit', '-m', 'fixture')
})

afterEach(() => {
  run('stop')
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

it('the shipped command started as a host starts it serves main and prints branch, head, and bundle', () => {
  const result = run('start')
  const text = `${result.stdout}${result.stderr}`
  expect(result.status, text).toBe(0)
  expect(text).toMatch(/branch=main\b/)
  expect(text).toMatch(/head=[0-9a-f]{7}\b/)
  expect(text).toMatch(/bundle=apps\/observe-ui\/dist\/assets\/index-selftest\.js/)
})
