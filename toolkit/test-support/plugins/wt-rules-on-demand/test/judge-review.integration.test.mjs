// Integration: the judge command as a real child process is the purpose here. The unit case in judge-review.test.mjs
// captures the launches with a double; only a real child proves the default spawn, its arguments, pipes and environment.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cliRunner } from '../scripts/judge-cases.mjs';

const REMOVED = ['ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL', 'CLAUDE_CODE_ENABLE_FUNCTION_HOOKS'];

async function executableFake(root) {
  const fake = join(root, 'fake-cli');
  // The fake has no extension: its own package.json keeps one in a parent directory from making it an ES module.
  await writeFile(join(root, 'package.json'), '{"type":"commonjs"}');
  await writeFile(fake, `#!/usr/bin/env node
const fs = require('node:fs'); fs.appendFileSync(process.env.CLAUDE_CONFIG_DIR + '/observed', JSON.stringify({env:process.env, args:process.argv.slice(2)}) + '\\n');
if (process.argv.includes('--help')) console.log('-p --output-format --model --tools --setting-sources --strict-mcp-config --mcp-config --settings --no-session-persistence');
else console.log(JSON.stringify({result:'{"verdict":"followed","reason":"ok"}',model:'m'}));
`);
  await chmod(fake, 0o755);
  return fake;
}

async function withEnvironment(values, run) {
  const previous = { ...process.env };
  Object.assign(process.env, values);
  try { return await run(); }
  finally {
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
    Object.assign(process.env, previous);
  }
}

test('a real judge child gets --help then the judgment, with the isolated profile and allow-listed environment', async (t) => {
  if (process.platform === 'win32') return t.skip('POSIX executable fixture');
  const root = await mkdtemp(join(tmpdir(), 'judge-real-child-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fake = await executableFake(root), profile = join(root, 'judge-profile');
  await mkdir(profile);
  const poison = { ...Object.fromEntries(REMOVED.map((key) => [key, 'poison'])), CLAUDE_CONFIG_DIR: join(root, 'caller'), WT_ROD_JUDGE_CONFIG_DIR: profile };
  const answer = await withEnvironment(poison, () => cliRunner('prompt', 'haiku', { binary: fake }));
  assert.deepEqual(answer, { answer: '{"verdict":"followed","reason":"ok"}', model: 'm' });
  const observed = (await readFile(join(profile, 'observed'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(observed.length, 2);
  assert.deepEqual(observed[0].args, ['--help']);
  assert.deepEqual(observed[1].args.slice(0, 2), ['-p', 'prompt']);
  for (const { env } of observed) {
    assert.equal(env.CLAUDE_CONFIG_DIR, profile);
    assert.equal(env.PATH, process.env.PATH);
    for (const key of REMOVED) assert.equal(env[key], undefined);
  }
});
