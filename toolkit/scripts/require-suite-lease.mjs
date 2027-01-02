import { hasSuiteLeaseAsync } from '../../plugin/bin/lib/suite-lock.mjs'

const quoteArgument = (value) => /^[\w./:-]+$/.test(value) ? value : `'${value.split("'").join("'\\''")}'`

// Validate the existing lease rather than introducing another admission mechanism.
export async function requireSuiteLease(command, env = process.env, argv = process.argv.slice(2)) {
  if (env.WT_SUITE_LOCK === '0') return
  if (await hasSuiteLeaseAsync(env)) return
  const suffix = argv.length ? ` ${argv.map(quoteArgument).join(' ')}` : ''
  throw new Error(`an inherited suite lease is required; run: ${command}${suffix}`)
}
