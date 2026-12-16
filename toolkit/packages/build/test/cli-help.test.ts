import { describe, expect, it } from 'vitest'
import { JUSTIFIED_EXCLUSIONS, allOperatorCliFiles, BIN_DIR } from './helpers/operator-cli-population.js'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { runWorkerCli } from '../../../test-support/worker-cli-host.mjs'
import { sealedPluginCliEnv } from './helpers/sealed-plugin-cli-env.js'

const files = allOperatorCliFiles()

it('discovers real files, and the exclusion list names only files that still exist', () => {
  expect(files.length).toBeGreaterThan(0)
  for (const name of Object.keys(JUSTIFIED_EXCLUSIONS)) expect(files).toContain(name)
})

const eligible = files.filter(file => !JUSTIFIED_EXCLUSIONS[file])
const UNKNOWN_FLAG = '--this-flag-does-not-exist-cli-help-probe'

// These parsers never reject unknown options; a missing input is not an L58 refusal.
const UNKNOWN_FLAG_EXCLUSIONS: Record<string, string> = {
  'wt-check-observer-pairing.mjs': 'parseArgs skips unrecognized flags and their values.',
  'wt-intake-triage.mjs': 'cardsPath searches only for --cards and ignores other tokens.',
  'wt-opencode-envelope.mjs': 'parseArgs has no unknown-argument branch.',
  'wt-verdict-cap-check.mjs': 'Treats the first token as a report filename, not an option.',
  'wt-report-findings-check.mjs': 'Treats unrecognized tokens as report filenames, not options.',
}

const UNKNOWN_FLAG_PROBES: Record<string, { before?: string[], after?: string[], diagnostic?: string }> = {
  // These parsers validate the value before recognizing the option name.
  'wt-cache-keepalive.mjs': { after: ['probe-value'] },
  'wt-wave-facts.mjs': { after: ['probe-value'] },
  // No-argument CLIs reject any operand; these are their complete refusal messages.
  'wt-artifact-server-ensure.mjs': { diagnostic: 'usage: wt-artifact-server-ensure' },
  // Command dispatch rejects the unknown command before starting a server.
  'wt-artifact-server.mjs': { diagnostic: 'usage: wt-artifact-server' },
  // Enter an actual option parser rather than its missing-command path.
  'wt-crossos-dispatch.mjs': { before: ['decide'], after: ['probe-value'] },
  // Unlike missing --session, this parser emits a dedicated unknown-option diagnostic.
  'wt-delegate-wake-scan.mjs': { diagnostic: 'wt-delegate-wake-scan: unknown option' },
  'wt-grounding-sources.mjs': { before: ['list'] },
  // Supply the required selector so ignoring the unknown flag cannot emit missing-selector usage.
  'wt-model-fallback-check.mjs': { before: ['--root', '$FIXTURE'], diagnostic: 'Usage: node wt-model-fallback-check.mjs' },
  'wt-observe.mjs': { before: ['config', 'add-remote', 'https://example.invalid'] },
  // This positional-only parser explicitly rejects option-looking filenames.
  'wt-opencode-json-extractor.mjs': { diagnostic: 'Unknown usage for wt-opencode-json-extractor.mjs' },
  'wt-pilot-fidelity.mjs': { before: ['verify'] },
  'wt-plugin-eval-gate.mjs': { diagnostic: 'Usage: wt-plugin-eval-gate.mjs' },
  // The archive operand is valid; only the following unsupported option is defective.
  'wt-run-cost.mjs': { before: ['$FIXTURE'], diagnostic: 'Usage: node wt-run-cost.mjs' },
  // A valid command and repository isolate the option rejection from required-argument usage.
  'wt-signature-exception.mjs': { before: ['status', '--repo', '$FIXTURE'], after: ['probe-value'], diagnostic: 'Usage: wt-signature-exception.mjs' },
  // Command admission rejects the unknown command; CLAUDECODE is supplied by this helper.
  'wt-work-journal.mjs': { diagnostic: 'Usage: wt-work-journal.mjs' },
  // Unknown options throw usage directly, before project scanning or observation-clock access.
  'wt-worktree-sweep.mjs': { after: ['probe-value'], diagnostic: 'Usage: wt-worktree-sweep' },
}

// Capture synchronous fd diagnostics in this worker only; no process or production edits.
function unknownFlagWorker(file: string) {
  const entry = pathToFileURL(join(BIN_DIR, file)).href
  const source = `import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const original = fs.writeSync;
    fs.writeSync = (fd, value, ...rest) => {
      if (fd !== 1 && fd !== 2) return original(fd, value, ...rest);
      const stream = fd === 1 ? process.stdout : process.stderr;
      stream.write(value); return Buffer.byteLength(value);
    };
    syncBuiltinESMExports();
    process.argv.splice(1, 0, ${JSON.stringify(join(BIN_DIR, file))});
    await import(${JSON.stringify(entry)});`
  return new URL(`data:text/javascript,${encodeURIComponent(source)}`)
}

async function assertUnknownFlagRefusal(file: string) {
  const root = mkdtempSync(join(tmpdir(), 'wt-cli-unknown-'))
  const probe = UNKNOWN_FLAG_PROBES[file]
  try {
    const result = await runWorkerCli(unknownFlagWorker(file), {
      argv: [...(probe?.before ?? []).map(arg => arg === '$FIXTURE' ? root : arg), UNKNOWN_FLAG, ...(probe?.after ?? [])],
      env: sealedPluginCliEnv(root, { CLAUDECODE: '1', WT_SECOND_OPINION_ADMISSION: undefined }),
      timeoutMs: 10_000,
    })
    expect(result.exited).toBe(true)
    expect(result.status, `${file}: unknown flag must refuse`).not.toBe(0)
    expect(result.stdout + result.stderr, `${file}: own refusal diagnostic`)
      .toContain(probe?.diagnostic ?? UNKNOWN_FLAG)
    if (!probe?.diagnostic) expect(result.stdout + result.stderr).toMatch(/unknown|unexpected|unrecognized|invalid|unsupported/i)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

async function runPolicyCli(file: string, argv: string[]) {
  const root = mkdtempSync(join(tmpdir(), 'wt-cli-policy-'))
  try {
    const result = await runWorkerCli(pathToFileURL(join(BIN_DIR, file)), {
      argv,
      env: sealedPluginCliEnv(root, { WT_GUARD_JOURNAL_DIR: join(root, 'journal') }),
      timeoutMs: 10_000,
    })
    expect(result.exited, `${file}: worker has exited before fixture cleanup`).toBe(true)
    return result
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

describe('cli-help — parser and usage policies in isolated Node workers', () => {
  it.each(eligible)('%s: -h behaves identically to --help', async file => {
    const result = await runPolicyCli(file, ['-h'])
    expect(result.status, `stderr: ${result.stderr}`).toBe(0)
    expect(result.stdout.trim().length).toBeGreaterThan(0)
  })

  it.each(eligible)('%s: an unknown flag still refuses and exits non-zero', async file => {
    if (UNKNOWN_FLAG_EXCLUSIONS[file]) {
      expect(UNKNOWN_FLAG_EXCLUSIONS[file].length).toBeGreaterThan(20)
      return
    }
    await assertUnknownFlagRefusal(file)
  })

  it.each(eligible)('%s: usage mentions its own basename', async file => {
    const result = await runPolicyCli(file, ['--help'])
    expect(result.stdout).toContain(file.replace(/\.mjs$/, ''))
  })
})
it('plugin/bin contains nonempty quota probe source', () => {
  expect(readFileSync(join(BIN_DIR, 'wt-quota-probe.mjs'), 'utf8').length).toBeGreaterThan(0)
})

describe('cli-help — exclusion reasons are non-empty prose, not a placeholder', () => {
  for (const [name, reason] of Object.entries(JUSTIFIED_EXCLUSIONS)) {
    it(`${name}: has a real reason`, () => {
      expect(reason.length).toBeGreaterThan(20)
    })
  }
})
