import { test as nodeTest } from 'node:test';
import { join } from 'node:path';
import { runScript } from './script-run.mjs';
import { runRulesCli } from '../test-support/rules-run.mjs';

export const instant = Date.UTC(2026, 2, 14, 12);
export function test(title, callback) {
  return nodeTest(title, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: instant });
    await callback(t);
  });
}

export function engine(args, { root, env }) {
  return runRulesCli(args, { cwd: root, env,
    policy: { platform: 'linux', managedFile: join(root, 'absent-policy.json') },
  });
}

export function command(module, args, fixture, host = {}) {
  return runScript(new URL(`../scripts/${module}.mjs`, import.meta.url), args, {
    cwd: fixture.project, env: fixture.env, now: () => new Date(instant), host,
  });
}

export function onboard(action, extra, fixture, host = {}) {
  const child = (...args) => engine(args, fixture);
  return command('onboard-project', [action, '--project', fixture.project, '--out', fixture.out,
    '--config-dir', fixture.config, ...extra], fixture, { child, childAsync: child, ...host });
}

export function followed(action, fixture) {
  return command('followed-projects', [action, '--config-dir', fixture.config,
    '--project', fixture.project], fixture);
}

export function controlledEngine() {
  const events = [], waiting = [];
  let notify;
  const child = (...args) => new Promise((resolve) => {
    events.push(['start', args[1]]);
    waiting.push({ args, resolve });
    notify?.();
  });
  const waitFor = async (count) => {
    while (waiting.length < count) await new Promise((resolve) => { notify = resolve; });
  };
  return { child, events, waiting, waitFor };
}

export async function finishProof(control) {
  const { writeFile } = await import('node:fs/promises');
  const { args, resolve } = control.waiting.shift();
  const output = args[args.indexOf('--output') + 1];
  await writeFile(output, JSON.stringify({ inspected: 1,
    byTrigger: [{ trigger: { kind: 'prompt', regex: 'x' }, matches: 1 }] }));
  control.events.push(['end', args[1]]);
  resolve({ status: 0, stdout: '', stderr: '' });
}

async function preparePool(f) {
  const { writeFile } = await import('node:fs/promises');
  for (let i = 1; i <= 4; i++) {
    await writeFile(`${f.project}/.claude/rules/r${i}.md`, `Rule ${i}.\n`);
  }
  await f.run('propose');
  for (let i = 1; i <= 4; i++) {
    const dir = `${f.out}/items/r${i}`;
    await writeFile(`${dir}/decision.json`, JSON.stringify({ decision: 'whole' }));
    await writeFile(`${dir}/spec.json`, JSON.stringify({
      'on-demand': { triggers: [{ kind: 'prompt', regex: 'x' }] },
      compliance: { kind: 'none', reason: 'manual' },
    }));
  }
}

async function poolRun(f, size, expectOk) {
  const assert = (await import('node:assert/strict')).default;
  const control = controlledEngine();
  const running = f.run('prove', ['--transcripts', f.transcripts, '--concurrency', String(size)],
    { childAsync: control.child });
  await control.waitFor(size);
  assert.equal(control.waiting.length, size, 'pool opens exactly the requested number');
  for (let completed = 0; completed < 4; completed++) {
    await finishProof(control);
    if (completed < 4 - size) await control.waitFor(size);
  }
  expectOk(await running);
  assert.equal(control.events.length, 8, 'expected a start+end pair per rule');
  assert.deepEqual(control.events.slice(0, size).map(([kind]) => kind), Array(size).fill('start'));
  if (size === 1) assert.deepEqual(control.events.map(([kind]) => kind),
    ['start', 'end', 'start', 'end', 'start', 'end', 'start', 'end']);
}

export async function concurrencyCase(t, fixture, expectOk) {
  const f = await fixture(t);
  await preparePool(f);
  await poolRun(f, 2, expectOk);
  await poolRun(f, 1, expectOk);
}
