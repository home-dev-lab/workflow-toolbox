// Keep the established helper API; executable replacement is an integration case.
import { fileURLToPath } from 'node:url'
import { assertResolverParity, assertCurrencyQualityParity } from './suite-lock-currency.integration.test.mjs'
export { assertCurrencyRefusal, assertResolverParity, assertCurrencyQualityParity } from './suite-lock-currency.integration.test.mjs'

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const plugin = process.env.WT_CURRENCY_TEST_PLUGIN_ROOT ?? fileURLToPath(new URL('../../../../../plugin', import.meta.url))
  if (process.argv.includes('--quality-parity')) console.log(`currency quality differential: ${assertCurrencyQualityParity(plugin)} cases passed`)
  else console.log(`resolver differential: ${assertResolverParity(plugin)} cases passed`)
}
