// Integration: the POSIX shell must interpret each rendered remedy as exactly one literal word.
import { execFileSync } from 'node:child_process'
import { expect, it } from 'vitest'
// @ts-expect-error runtime .mjs helper under plugin/bin/lib/
import { quoteRemedyWord } from '../../../../plugin/bin/lib/remedy-quote.mjs'

it('round-trips hostile words through sh (requires a POSIX shell)', (context) => {
  const env = { PATH: '/usr/bin:/bin', LC_ALL: 'C' }
  const probe = execShellProbe(env)
  if (probe) context.skip(probe)
  for (const value of ['C:/$(printf WRONG)/repo', 'C:/`printf WRONG`/repo', "it's a repo", 'C:\\Users\\me\\repo', 'a b', '%X%', 'a!b', 'C:\\my dir\\']) {
    const printed = execFileSync('sh', ['-c', `printf "%s\\n" ${quoteRemedyWord(value)}`], { encoding: 'utf8', env })
    expect(printed).toBe(`${value}\n`)
  }
})

function execShellProbe(env: Record<string, string>): string | null {
  if (process.platform === 'win32') return 'POSIX shell interpretation is unavailable on Windows'
  try { execFileSync('sh', ['-c', ':'], { env }); return null }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'sh is not installed'
    throw error
  }
}
