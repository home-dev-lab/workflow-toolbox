// Integration: checks POSIX device-parent traversal against the kernel's real /dev/null identity.
import { expect, it } from 'vitest'
// @ts-expect-error runtime host helper
import { canonicalDirectory } from '../../../../plugin/bin/lib/host/canonical-path.mjs'

it.skipIf(process.platform === 'win32')('R4 rejects /dev/null parent traversal [POSIX device path only]', () => {
  expect(canonicalDirectory('/dev/null/../gone')).toBeNull()
})
