// The Node test suite is registered in this runner instead of launching a second process.
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { createRequire } from 'node:module'
import ts from 'typescript'
// @ts-expect-error runtime module
import { importPlugin } from '../../../test-support/in-process-plugin.mjs'
import { expect, it } from 'vitest'

const source = readFileSync(new URL('./wt-lane-all-429.test.mjs', import.meta.url), 'utf8')
const require = createRequire(new URL('./wt-lane-all-429.test.mjs', import.meta.url))
const cases: string[] = []
const verdicts = importPlugin(new URL('../../../../plugin/bin/lib/host/lane-all-429.mjs', import.meta.url))
const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText
runInNewContext(`(function(require, exports) {${code}\n})`, { Buffer, setImmediate })(
  (name: string) => {
    if (name === 'node:test') return { test: (name: string, body: () => unknown) => { cases.push(name); it(name, body) } }
    if (name.endsWith('/lane-all-429.mjs')) return verdicts
    if (name.endsWith('/endpoint-relay-fixture.mjs')) {
      const helper = require(name)
      return { ...helper, endpointRelayFixture: (options: Record<string, unknown>) => helper.endpointRelayFixture({ minimum: 3, ...options }) }
    }
    return require(name)
  }, {},
)

it('registers all seven model bridge and worker verdict locks', () => {
  expect(cases).toEqual([
    'bridge observes each completed refusal without recording credentials',
    'streamed success reaches the child byte-identical and is observed',
    'all-429 stops through the worker callback with distinct exit and relay line',
    'success, other failure, transport and below threshold never stop',
    'https is unavailable once and leaves final configuration byte-identical',
    'final-precedence content pins relay despite a project baseURL override',
    'HTTP framing handles fragmented chunked and content-length keepalive',
  ])
})
