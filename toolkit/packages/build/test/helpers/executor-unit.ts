import path from 'node:path'
import { fileURLToPath } from 'node:url'
// @ts-expect-error shared runtime source-function adapter
import { sourceFunctions } from '../../../../test-support/source-functions.mjs'

export function executorUnitFixture(supplied?: string) {
  const root = path.resolve('/workspace'), brief = path.resolve('/inputs/brief.md')
  let text = ''
  const functions = sourceFunctions(fileURLToPath(new URL('../../../../../plugin/bin/lib/claude-executor-core.mjs', import.meta.url)), [
    'repoCommitValue', 'executorCommitAndVariantError', 'parseExecutorArgs', 'executorBrief',
  ], {
    path,
    laneHostDir: (directory: string) => `${directory}-host`,
    laneWritablePath: (directory: string, file: string) => file.startsWith(directory + path.sep),
    fs: {
      readFileSync: (file: string, encoding: string) => {
        if (file !== brief || encoding !== 'utf8') throw Error('unexpected read')
        return text
      },
      realpathSync: (file: string) => { if (file !== root) throw Error('unexpected realpath'); return root },
      readdirSync: (directory: string, options: unknown) => {
        if (directory !== path.dirname(brief) || JSON.stringify(options) !== '{"withFileTypes":true}') throw Error('unexpected readdir')
        return [{ name: 'brief.md', isFile: () => true }]
      },
    },
  }, supplied)
  return {
    root, brief, write: (value: string) => { text = value },
    parse: (argv: string[]) => functions.parseExecutorArgs(argv),
    launch: (options: unknown) => functions.executorBrief(options),
  }
}
