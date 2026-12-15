import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

it('derives both policy and checker paths from TRUSTED_ROOT', () => {
  const yaml = readFileSync(new URL('../../../../.github/workflows/signatures.yml', import.meta.url), 'utf8')
  expect(yaml).toContain('ref: ${{ github.event.pull_request.base.sha }}')
  expect(yaml).toContain('path: trusted')
  expect(yaml).toContain('TRUSTED_ROOT=trusted')
  expect(yaml).toContain('TRUSTED_ROOT="$GITHUB_WORKSPACE"')
  expect(yaml).toContain('gpg.ssh.allowedSignersFile "$TRUSTED_ROOT/.github/allowed_signers"')
  expect(yaml).toContain('CHECKER="$TRUSTED_ROOT/plugin/bin/wt-check-commit-signatures.mjs"')
  expect(yaml).toContain("Trusted checkout 'trusted/' is missing on a pull_request event")
  expect(yaml).not.toMatch(/\[ -n "\$\{PR_BASE:-\}" \] && \[ -d trusted \]/)
  expect(yaml).toContain('node "$CHECKER" --repo "$GITHUB_WORKSPACE"')
  expect(yaml).not.toContain('CHECKER=plugin/bin/wt-check-commit-signatures.mjs')
  expect(yaml).not.toContain('gpg.ssh.allowedSignersFile "$GITHUB_WORKSPACE/.github/allowed_signers"')
})
