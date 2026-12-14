import { describe, expect, it } from 'vitest'
import { isolateGitEnvironment } from '../../../test-support/git-config-environment.js'
import { originPath } from '../../../test-support/git-origin-path.js'

it('reads the origin of a scope line in the plain, the Git for Windows quoted and the octal-escaped forms', () => {
  const windows = 'global\tfile:"C:\\\\Users\\\\RUNNER~1\\\\AppData\\\\Local\\\\Temp\\\\wt-git-config-suite-5wvUPJ\\\\gitconfig"\tuser.name=Workflow Toolbox Test'
  expect(originPath(windows)).toBe('C:/Users/RUNNER~1/AppData/Local/Temp/wt-git-config-suite-5wvUPJ/gitconfig')
  expect(originPath('global\tfile:/tmp/wt-git-config-suite-x/gitconfig\tcommit.gpgsign=false')).toBe('/tmp/wt-git-config-suite-x/gitconfig')
  expect(originPath('global\tfile:"/tmp/caf\\303\\251/gitconfig"\ttag.gpgsign=false')).toBe('/tmp/café/gitconfig')
  expect(originPath('global\tfile:"/tmp/a\\"b/gitconfig"\tk=v')).toBe('/tmp/a"b/gitconfig')
})

// Captured worker-environment operation from the original setup module. Kept independent
// of the extracted implementation so output, deletion order and property reads can differ.
function originalIsolation(env: NodeJS.ProcessEnv, globalConfig: string): void {
  env.GIT_CONFIG_GLOBAL = globalConfig
  env.GIT_CONFIG_NOSYSTEM = '1'
  delete env.GIT_CONFIG_PARAMETERS
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+)$/.test(key)) delete env[key]
  }
  delete env.SSH_AUTH_SOCK
}

function observed(run: typeof isolateGitEnvironment, input: NodeJS.ProcessEnv) {
  const events: unknown[][] = []
  const values = { ...input }
  const env = new Proxy(values, {
    set(target, key, value) { events.push(['set', key, value]); return Reflect.set(target, key, value) },
    deleteProperty(target, key) { events.push(['delete', key]); return Reflect.deleteProperty(target, key) },
    ownKeys(target) { events.push(['keys']); return Reflect.ownKeys(target) },
    getOwnPropertyDescriptor(target, key) {
      events.push(['descriptor', key]); return Reflect.getOwnPropertyDescriptor(target, key)
    },
    get(target, key) { events.push(['get', key]); return Reflect.get(target, key) },
  })
  let error: unknown
  let result: unknown
  try { result = run(env, '/fixture/owned/gitconfig') } catch (caught) { error = caught }
  return { result, error, values, events }
}

describe('Git worker environment isolation', () => {
  it.each([undefined, '', 'inherited'])('overwrites scope and deletes inherited injection values (%j)', (value) => {
    const env = { GIT_CONFIG_GLOBAL: value, GIT_CONFIG_NOSYSTEM: value, GIT_CONFIG_PARAMETERS: value,
      GIT_CONFIG_COUNT: value, GIT_CONFIG_KEY_0: value, GIT_CONFIG_VALUE_0: value, SSH_AUTH_SOCK: value }
    expect(isolateGitEnvironment(env, '/fixture/owned/gitconfig')).toBeUndefined()
    expect(env).toEqual({ GIT_CONFIG_GLOBAL: '/fixture/owned/gitconfig', GIT_CONFIG_NOSYSTEM: '1' })
  })

  it('removes every numeric key/value index while retaining near matches and unrelated settings', () => {
    const env = { GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_12: 'one', GIT_CONFIG_VALUE_12: 'two',
      GIT_CONFIG_KEY_001: 'three', GIT_CONFIG_VALUE_001: 'four', XGIT_CONFIG_COUNT: 'keep-prefix',
      GIT_CONFIG_COUNT_EXTRA: 'keep-suffix', GIT_CONFIG_KEY_: 'keep-empty', GIT_CONFIG_VALUE_x: 'keep-text',
      GIT_CONFIG_KEY_1_EXTRA: 'keep-tail', HOME: '/fixture/home', PATH: '/fixture/bin' }
    isolateGitEnvironment(env, '/fixture/owned/gitconfig')
    expect(env).toEqual({ XGIT_CONFIG_COUNT: 'keep-prefix', GIT_CONFIG_COUNT_EXTRA: 'keep-suffix',
      GIT_CONFIG_KEY_: 'keep-empty', GIT_CONFIG_VALUE_x: 'keep-text', GIT_CONFIG_KEY_1_EXTRA: 'keep-tail',
      HOME: '/fixture/home', PATH: '/fixture/bin', GIT_CONFIG_GLOBAL: '/fixture/owned/gitconfig', GIT_CONFIG_NOSYSTEM: '1' })
  })
})

describe('Git isolation extraction comparison', () => {
  it.each([
    {},
    { HOME: '/fixture/home', SSH_AUTH_SOCK: '/fixture/agent' },
    { GIT_CONFIG_COUNT: '', GIT_CONFIG_KEY_0: '', GIT_CONFIG_VALUE_0: '' },
    { GIT_CONFIG_PARAMETERS: 'sign=true', GIT_CONFIG_KEY_12: 'commit.gpgsign', GIT_CONFIG_VALUE_12: 'true' },
    { GIT_CONFIG_GLOBAL: '', GIT_CONFIG_NOSYSTEM: '', XGIT_CONFIG_COUNT: 'retained' },
    { GIT_CONFIG_COUNT: undefined, GIT_CONFIG_KEY_001: undefined, GIT_CONFIG_VALUE_001: undefined },
  ])('preserves the complete operation trace for %j', (input) => {
    expect(observed(isolateGitEnvironment, input)).toEqual(observed(originalIsolation, input))
  })

  it('propagates assignment failures at the same boundary', () => {
    const denied = () => Object.freeze({ GIT_CONFIG_GLOBAL: 'inherited' })
    expect(() => isolateGitEnvironment(denied(), '/fixture/config')).toThrow(TypeError)
    expect(() => originalIsolation(denied(), '/fixture/config')).toThrow(TypeError)
  })
})
