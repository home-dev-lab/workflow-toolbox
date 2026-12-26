// Integration: the native Bash parser must accept every generated rewrite.
import { spawnSync } from 'node:child_process'
import { expect, it } from 'vitest'
// @ts-expect-error runtime module
import { describeRemedy, scanRmCriticalPath } from '../../../../plugin/bin/lib/rm-critical-path-core.mjs'

it('Bash accepts the full rewrite family', (context) => {
  const probe = spawnSync('bash', ['--version'], { encoding: 'utf8' })
  if ((probe.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') context.skip('Bash is not installed')
  for (const target of ['$D/*.log', '"$D/"', '"$D"/*.log', '"${D}/*.log"', '${D}/*.log']) {
    const command = `rm -rf ${target}`
    const rewritten = describeRemedy(command, scanRmCriticalPath(command, { cwd: '/work/project', home: '/home/tester' })).rewritten
    expect(rewritten).not.toBeNull()
    expect(spawnSync('bash', ['-n'], { input: rewritten, encoding: 'utf8' }).status).toBe(0)
  }
})
