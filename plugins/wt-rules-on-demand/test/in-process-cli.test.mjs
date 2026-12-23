import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runScript, inheritedPreloads } from './in-process-cli.mjs';
import { withFakeDate } from './fake-date.mjs';

const inline = (source) => new URL(`data:text/javascript,${encodeURIComponent(source)}`);

test('scripts have isolated argv, environment, streams and exit status', async (t) => {
  // A file, like every real caller: Node leaves the script path out of argv for a data: worker.
  const root = await mkdtemp(join(tmpdir(), 'in-process-cli-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const script = join(root, 'script.mjs');
  const source = 'console.log(JSON.stringify([process.argv.slice(2), process.env])); console.error("err"); process.exitCode=3';
  await writeFile(script, source);
  const result = await runScript(script, ['arg'], { env: { ONLY: 'fixture' } });
  assert.equal(result.status, 3);
  assert.deepEqual(JSON.parse(result.stdout), [['arg'], { ONLY: 'fixture' }]);
  assert.equal(result.stderr, 'err\n');
  await assert.rejects(runScript(inline(''), [], {}), /explicit env object/);
});

test('script exceptions become status one and stderr', async () => {
  const result = await runScript(inline('throw new Error("fixture failure")'), [], { env: {} });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /^Error: fixture failure\n/);
});

test('only module preloads are inherited', () => {
  assert.deepEqual(inheritedPreloads(['--import', 'file:///a.mjs', '--require=b.cjs', '--stack-trace-limit=10', '--import=file:///c.mjs', '--require']),
    ['--import=file:///a.mjs', '--require=b.cjs', '--import=file:///c.mjs']);
  assert.deepEqual(inheritedPreloads(['--imports=x']), []);
});

test('worker timestamps use the explicit fake clock, including zero', async () => {
  const source = 'console.log(JSON.stringify([Date.now(),new Date().toISOString(),new Date(7).getTime()]))';
  const result = await runScript(inline(source), [], { env: {}, clockMs: 0 });
  assert.deepEqual(JSON.parse(result.stdout), [0, '1970-01-01T00:00:00.001Z', 7]);
});

test('fake Date is restored after success and failure', async () => {
  const RealDate = Date;
  const values = await withFakeDate(0, (clock) => {
    clock.advance(5);
    return [clock.now(), new Date(7).getTime()];
  });
  assert.deepEqual(values, [5, 7]);
  assert.equal(Date, RealDate);
  await assert.rejects(withFakeDate(0, () => { throw new Error('fixture'); }), /fixture/);
  assert.equal(Date, RealDate);
});
