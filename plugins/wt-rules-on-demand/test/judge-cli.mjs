// judge-cases' command line, run in process through its exported main: no node child, no inherited environment.
// Console output is recorded for the case and restored after it. A refusal is main's rejection; the entry that turns
// it into "judge-cases: <message>" and exit status 1 is run for real once, in judge-cases.integration.test.mjs.
import { main } from '../scripts/judge-cases.mjs';
import { gitDouble } from './git-double.mjs';

const printed = (mock) => mock.mock.calls.map((call) => `${call.arguments.join(' ')}\n`).join('');

export async function judgeCli(t, argv, git = gitDouble()) {
  const log = t.mock.method(console, 'log', () => {});
  const error = t.mock.method(console, 'error', () => {});
  try {
    await main([...argv], { git: git.run });
    return { stdout: printed(log), stderr: printed(error), git };
  } finally {
    log.mock.restore();
    error.mock.restore();
  }
}
