// Integration: each substitution case measures actual V8 heap allocation in a fresh --expose-gc process.
import { spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { expect, it } from 'vitest'

const parser = new URL('../../../../plugin/bin/lib/settings-hook-command.mjs', import.meta.url)

it.each(['command', 'backtick'])('bounds transient heap for a wide %s substitution', kind => {
  const program = `
    import { settingsHookScripts } from ${JSON.stringify(parser.href)};
    const width = 150_000;
    const script = '/fixture/' + 'segment-'.repeat(16) + '/hook.mjs';
    const body = ('node "' + script + '" ;').repeat(width);
    const command = ${JSON.stringify(kind)} === 'command' ? 'echo $(' + body + ')' : 'echo \x60' + body + '\x60';
    global.gc();
    const before = process.memoryUsage().heapUsed;
    const scripts = settingsHookScripts(command);
    const allocated = process.memoryUsage().heapUsed - before;
    console.log(JSON.stringify({ count: scripts.length, valid: scripts.every(value => value === script), allocated }));
  `
  const child = spawnSync(process.execPath, ['--expose-gc', '--input-type=module', '-e', program], {
    encoding: 'utf8', env: { NODE_V8_COVERAGE: '' },
  })
  expect(child.status, child.stderr).toBe(0)
  const result = JSON.parse(child.stdout)
  expect(result.count).toBe(150_000)
  expect(result.valid).toBe(true)
  expect(result.allocated, 'wide parser transient heap stays below 256 MiB').toBeLessThan(256 * 1024 * 1024)
})
