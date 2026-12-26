import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { scriptHost } from '../scripts/script-host.mjs';
import { runScript } from './script-run.mjs';

const hostModule = new URL('../scripts/script-host.mjs', import.meta.url).href;
const now = () => new Date(0);

// A one-line command that asks for its host as `asks` and then runs `body`.
async function command(t, body, asks = 'import.meta.url') {
  const root = await mkdtemp(join(tmpdir(), 'rod-script-run-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'real'));
  const file = join(root, 'real', 'command.mjs');
  await writeFile(file, `import { scriptHost } from ${JSON.stringify(hostModule)};\nconst host = scriptHost(${asks});\n${body}\n`);
  return { root, file, run: (path = file, host = {}) => runScript(pathToFileURL(path), ['sample'], { cwd: root, env: {}, now, host }) };
}

test('a command reached through a symlinked path receives the registered host', async (t) => {
  const f = await command(t, `host.log(host.argv().slice(2).join(), host.now().toISOString());`);
  await symlink(join(f.root, 'real'), join(f.root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.deepEqual(await f.run(join(f.root, 'linked', 'command.mjs')),
    { status: 0, stdout: 'sample 1970-01-01T00:00:00.000Z\n', stderr: '' });
});

for (const [label, name] of [['the same file name', 'command.mjs'], ['the same evaluation query', 'renamed.mjs']]) {
  test(`a registered command asking under another path is refused: ${label}`, async (t) => {
    const f = await command(t, `host.log('reached the real process');`,
      `new URL('../other/${name}' + new URL(import.meta.url).search, import.meta.url)`);
    await mkdir(join(f.root, 'other'));
    await writeFile(join(f.root, 'other', name), '');
    await assert.rejects(f.run(), /script host registered for .*command\.mjs.*but the module asks as/);
    // The refused registration is gone: an ordinary lookup reaches the process again.
    assert.equal(scriptHost(pathToFileURL(f.file)).argv(), process.argv);
  });
}

test('another command loaded as a library keeps the process host while a registration waits', async (t) => {
  const f = await command(t, '');
  await writeFile(join(f.root, 'real', 'library.mjs'),
    `import { scriptHost } from ${JSON.stringify(hostModule)};\nexport const library = scriptHost(import.meta.url);\n`);
  const source = `import { library } from './library.mjs';\nimport { scriptHost } from ${JSON.stringify(hostModule)};\n`
    + `const host = scriptHost(import.meta.url);\nhost.log(library.argv() === process.argv, host.argv().at(-1));\n`;
  await writeFile(f.file, source);
  assert.equal((await f.run()).stdout, 'true sample\n');
});

for (const [name, call] of [['spawn', `host.spawn(process.execPath, ['--version'])`],
  ['spawnSync', `host.spawnSync(process.execPath, ['--version'])`], ['kill', 'host.kill(process.pid, 0)'], ['sleep', 'await host.sleep(0)']]) {
  test(`${name} is refused unless the test provides it`, async (t) => {
    const f = await command(t, `${call}; host.log('returned');`);
    await assert.rejects(f.run(), new RegExp(`this test does not provide ${name}`));
    const calls = [];
    assert.equal((await f.run(f.file, { [name]: (...args) => { calls.push(args); } })).stdout, 'returned\n');
    assert.equal(calls.length, 1);
  });
}
