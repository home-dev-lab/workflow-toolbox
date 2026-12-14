import { inProcessCli } from './in-process-cli.mjs'

export function signatureCli(args: string[]) {
  const errors: string[] = []
  const helper = inProcessCli(new URL('../../../../../plugin/bin/lib/cli-help.mjs', import.meta.url), { modules: {} })
  const result = inProcessCli(new URL('../../../../../plugin/bin/wt-check-commit-signatures.mjs', import.meta.url), {
    args,
    modules: {
      'node:child_process': { spawnSync() { throw new Error('parser must refuse before git runs') } },
      './lib/commit-signature-core.mjs': {},
      './lib/cli-help.mjs': helper.exports,
    },
    globals: { console: { error(message: string) { errors.push(message) } } },
  })
  return { ...result, stderr: errors.join('\n') + '\n' }
}
