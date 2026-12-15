// Integration: verify OS nice inheritance and priority setup in the actual shipped executable.
import { spawnSync } from '../../../test-support/bounded-hook-spawn.mjs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { expect, it } from 'vitest'

const root = fileURLToPath(new URL('../../../../plugin/', import.meta.url))
const moduleUrl = (name: string) => pathToFileURL(join(root, `bin/lib/host/${name}.mjs`)).href
const frame = (value: object) => {
  const body = JSON.stringify({ jsonrpc: '2.0', ...value })
  return Buffer.from(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
}

it('lowers a real wrapper process and its subsequently spawned backend', () => {
  const code = `import { lowerTsPriority } from ${JSON.stringify(moduleUrl('ts-priority'))};
    import os, { getPriority } from 'node:os'; import { spawnSync } from 'node:child_process'; import { syncBuiltinESMExports } from 'node:module';
    let calls = 0; const original = os.setPriority; os.setPriority = (...args) => { calls++; return original(...args) }; syncBuiltinESMExports();
    lowerTsPriority(); const child = spawnSync(process.execPath, ['-e', 'console.log(require("node:os").getPriority())'], { encoding: 'utf8' });
    console.log(JSON.stringify({ parent: getPriority(), child: Number(child.stdout.trim()), status: child.status, calls }));`
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', timeout: 30_000 })
  expect(result.status, result.stderr).toBe(0)
  expect(JSON.parse(result.stdout)).toMatchObject({ parent: 19, child: 19, status: 0 })
  expect(JSON.parse(result.stdout).calls).toBeGreaterThanOrEqual(1)
})

it('applies lowest priority in the shipped executable before receiving requests', () => {
  const observe = 'data:text/javascript,import os from "node:os";import{syncBuiltinESMExports}from"node:module";const original=os.setPriority;os.setPriority=(...args)=>{process.stderr.write("set-priority="+args);return original(...args)};syncBuiltinESMExports();process.on("exit",()=>process.stderr.write("priority="+os.getPriority()))'
  const result = spawnSync(process.execPath, ['--import', observe, join(root, 'bin/wt-tsls.mjs')], {
    input: frame({ method: 'exit' }), encoding: 'utf8', timeout: 30_000,
  })
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout).toBe('')
  expect(result.stderr).toContain('priority=19')
  expect(result.stderr).toContain('set-priority=0,19')
})
