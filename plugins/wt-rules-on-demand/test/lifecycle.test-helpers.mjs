import { test as nodeTest } from 'node:test';
import { join } from 'node:path';
import { runScript } from './script-run.mjs';
import { runRulesCli } from '../test-support/rules-run.mjs';
import { cleanEnv } from './clean-env.mjs';
import { migrateRule as migrate } from '../scripts/rule-lifecycle-lib.mjs';
import { withFakeDate } from './fake-date.mjs';

export const instant = Date.UTC(2026, 2, 14, 12);
export function test(title, callback) {
  return nodeTest(title, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: instant });
    await callback(t);
  });
}

// These cases start a real quality or rollback process, which reads the machine's clock: the case must share it.
export const childProcessTest = (title, callback) => nodeTest(title, (t) => withFakeDate(instant, () => callback(t)));

export function migrateRule(root, rule, spec, proof, options = {}) {
  return migrate(root, rule, spec, proof, { configDir: join(root, 'config'), ...options });
}

export function rollback(args, root, env = {}) {
  return runScript(new URL('../scripts/rollback-check.mjs', import.meta.url), args, {
    cwd: root, env: cleanEnv({ HOME: root, USERPROFILE: root,
      CLAUDE_CONFIG_DIR: join(root, 'config'), ...env }), now: () => new Date(instant),
    host: { spawn: () => { throw new Error('unexpected child'); } },
  });
}

export function rules(args, root, env = {}) {
  return runRulesCli(args, { cwd: root,
    env: cleanEnv({ HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: join(root, 'config'), ...env }),
    policy: { platform: 'linux', managedFile: join(root, 'absent-policy.json') },
  });
}
