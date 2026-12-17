// Integration: real CLI entries must forward selected models to the executable provider boundary.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { sealedPluginCliEnv } from './helpers/sealed-plugin-cli-env.js'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
const provider = `import fs from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('--version')) console.log('model-fixture');
else if (args.includes('--pure')) console.log('[{"name":"workflow-toolbox-allowed-sentinel"}]');
else if (args.includes('debug')) console.log('[]');
else if (args[0] === 'providers') console.log('authenticated');
else {
  fs.appendFileSync(process.env.CAPTURE, args[args.indexOf('--model') + 1] + '\\n');
  if (process.env.RETRY && !fs.existsSync(process.env.RETRY)) {
    fs.writeFileSync(process.env.RETRY, 'once'); console.error('429 rate limit'); process.exitCode = 1;
  } else console.log(JSON.stringify({type:'text',part:{text:'{"status":"clean"}'}}));
}`

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'model-wiring-')); roots.push(root)
  const bin = join(root, 'bin'), config = join(root, 'config'), capture = join(root, 'models')
  mkdirSync(bin); mkdirSync(config)
  const source = join(root, 'provider.mjs'); writeFileSync(source, provider)
  writeFileSync(join(bin, 'opencode'), `#!/bin/sh\nexec "${process.execPath}" "${source}" "$@"\n`)
  chmodSync(join(bin, 'opencode'), 0o755)
  writeFileSync(join(bin, 'opencode.cmd'), `@echo off\r\n"${process.execPath}" "${source}" %*\r\n`)
  const env = sealedPluginCliEnv(root, { CLAUDE_CONFIG_DIR: config, PATH: `${bin}${delimiter}${process.env.PATH}`,
    OPENCODE_MODEL: undefined, WT_LANE_SANDBOX: 'off', WT_LANE_SKILLS: '', CAPTURE: capture,
    WT_EXTERNAL_MODEL_ENV_ALLOW: 'CAPTURE,RETRY', WT_ENVELOPE_WORKDIR: join(root, 'output'),
    WT_OPENCODE_VERIFY_MODEL: 'openai/wiring-primary', WT_OPENCODE_VERIFY_FALLBACK_MODEL: 'openai/wiring-retry',
    WT_OPENCODE_ENVELOPE_MODEL: 'openai/wiring-primary', WT_OPENCODE_ENVELOPE_FALLBACK_MODEL: 'openai/wiring-retry',
    WT_OBSERVER_MODEL: 'openai/wiring-primary', WT_ENVELOPE_INTERCEPT_MODEL: 'openai/wiring-primary' })
  return { root, config, capture, env }
}

function entryInput(f: ReturnType<typeof fixture>, script: string) {
  if (script === 'wt-opencode-verify.mjs') return { args: ['--dir', f.root, '--id', 'one', '--stdin'], input: 'check' }
  if (script === 'wt-opencode-envelope.mjs') {
    const tasks = join(f.root, 'tasks.json'); writeFileSync(tasks, '[{"id":"one","prompt":"check"}]')
    return { args: [tasks, '--dir', f.root], input: '' }
  }
  if (script === 'wt-envelope-intercept-hook.mjs') return { args: [], input: JSON.stringify({
    hook_event_name: 'PreToolUse', tool_name: 'Agent', cwd: f.root,
    tool_input: { subagent_type: 'workflow-toolbox:opencode-verifier', prompt: 'check' },
  }) }
  const session = join(f.config, 'projects', f.root.replace(/[^A-Za-z0-9-]/g, '-'))
  mkdirSync(session, { recursive: true })
  writeFileSync(join(session, 'wiring.jsonl'), JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: 'check' }] } }) + '\n')
  const index = join(f.root, 'index.md'); writeFileSync(index, 'synthetic lesson\n')
  Object.assign(f.env, { CLAUDE_CODE_SESSION_ID: 'wiring', WT_OBSERVER_STATE_DIR: join(f.root, 'observer'),
    WT_QUEUE_GATE_DIR: join(f.root, 'queue'), WT_OBSERVER_COST_LOG: join(f.root, 'cost.jsonl') })
  return { args: ['--once', '--project', f.root, '--index', index], input: '' }
}

it.each(['wt-opencode-verify.mjs', 'wt-opencode-envelope.mjs', 'wt-observer.mjs', 'wt-envelope-intercept-hook.mjs'])(
  '%s forwards models through its real entry', script => {
    const f = fixture(), { args, input } = entryInput(f, script)
    const retry = script === 'wt-opencode-verify.mjs' || script === 'wt-opencode-envelope.mjs'
    if (retry) f.env.RETRY = join(f.root, 'retry')
    const result = spawnSync(process.execPath, [resolve(import.meta.dirname, '../../../../plugin/bin', script), ...args], {
      cwd: f.root, env: f.env, encoding: 'utf8', input,
    })
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
    expect(readFileSync(f.capture, 'utf8')).toBe(retry ? 'openai/wiring-primary\nopenai/wiring-retry\n' : 'openai/wiring-primary\n')
  },
)
