import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { measureInputs } from '../scripts/quality-check.mjs';
import { runScript as runInWorker } from './in-process-cli.mjs';
import { withFakeDate } from './fake-date.mjs';

export const readerEnv = (f) => ({ CLAUDE_CONFIG_DIR: f.config, HOME: dirname(f.config),
  CLAUDE_PLUGIN_DATA: '', CLAUDE_PLUGIN_ROOT: '',
  WT_ROD_TEST_MANAGED_SETTINGS: join(dirname(f.config), 'absent-managed.json') });
const script = (name) => fileURLToPath(new URL(`../scripts/${name}`, import.meta.url));

// A scoped counterpart to the shared helper: other lanes keep its original exports. `runScript` runs each reader; a
// test whose files are in memory hands in memory-cli.mjs's.
export async function readerTotals(f, storeObject, { clockMs = 1790848800000, runScript = runInWorker } = {}) {
  const storePath = join(f.config, 'plugins', 'store', 'wt-rules-on-demand_test.json');
  await mkdir(dirname(storePath), { recursive: true });
  await writeFile(storePath, JSON.stringify(storeObject));
  const run = async (name, args) => {
    const result = await runScript(script(name), args, { env: readerEnv(f), clockMs });
    if (result.status !== 0) throw new Error(`${name} exited ${result.status}: ${result.stderr}`);
    return JSON.parse(result.stdout);
  };
  const reports = await run('compliance-report.mjs', ['--project', f.project, '--config-dir', f.config,
    '--rules-dir', join(f.config, 'rules-on-demand'), '--json']);
  const report = reports['sample.md'] ?? {};
  const reconcile = await run('serve-verdict-reconcile.mjs', ['--config-dir', f.config, '--json']);
  const rollback = (await run('rollback-check.mjs', ['--user', '--project', f.project,
    '--config-dir', f.config, '--dry-run', '--json']))[0] ?? {};
  const inputs = await withFakeDate(clockMs, () => measureInputs([f.config], [], join(f.config, 'measures')));
  const triggerErrors = Object.values(inputs.store.sessions).reduce((sum, session) => sum + Object.values(session.contexts ?? {})
    .reduce((n, ctx) => n + (ctx.triggerErrors?.length ?? 0), 0), 0);
  const total = (field) => Object.values(reports).reduce((sum, row) => sum + (Number(row?.[field]) || 0), 0);
  return { served: report.served ?? 0, verdictRows: report.injections ?? 0, deliveries: reconcile.result.serves,
    joinedRows: reconcile.result.rows, applicable: rollback.applicable ?? 0, followed: rollback.followed ?? 0,
    servedTotal: total('served'), copies: total('copies'), triggerErrors };
}
