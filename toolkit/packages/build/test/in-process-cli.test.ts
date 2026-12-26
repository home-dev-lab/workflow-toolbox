import { expect, it } from 'vitest'
import { inProcessCli } from './helpers/in-process-cli.mjs'
const url = new URL('./fixtures/in-process.mjs', import.meta.url)
it('preserves string contents while renaming a module-local require binding', () => {
  const result = inProcessCli(url, { source: `import {createRequire} from 'node:module'; const require=createRequire(import.meta.url); process.stdout.write(require('fixture'));`,
    modules: { 'node:module': { createRequire: (value: string) => {
      expect(value).toBe(url.href)
      return (name: string) => { expect(name).toBe('fixture'); return "require('literal')" }
    } } } })
  expect(result.stdout).toBe("require('literal')")
})
it('models exit as terminal even inside a production try/catch', () => {
  const result = inProcessCli(url, { modules: {}, source: 'try { process.exit(7) } catch (error) { process.stdout.write("caught") }; process.stdout.write("after")' })
  expect(result.status).toBe(7)
  expect(result.stdout).toBe('')
})
it('preserves ordinary catch handling and thrown-error identity', () => {
  const error = new Error('fixture')
  const result = inProcessCli(url, { modules: { fixture: error }, source: 'try { throw require("fixture") } catch (error) { process.stderr.write(error.message) }' })
  expect(result.stderr).toBe('fixture')
  expect(() => inProcessCli(url, { modules: { fixture: error }, source: 'throw require("fixture")' })).toThrow(error)
})
it('records process.exitCode and rejects dependencies that were not provided', () => {
  expect(inProcessCli(url, { modules: {}, source: 'process.exitCode = 73' }).status).toBe(73)
  expect(() => inProcessCli(url, { modules: {}, source: 'require("unprovided")' })).toThrow('unprovided import: unprovided')
})
it('uses the private cwd override and preserves the original omitted default', () => {
  const source = 'process.stdout.write(process.cwd())'
  expect(inProcessCli(url, { modules: {}, source }).stdout).toBe('/fixture')
  expect(inProcessCli(url, { modules: {}, source, cwd: '/owned/case' }).stdout).toBe('/owned/case')
})
