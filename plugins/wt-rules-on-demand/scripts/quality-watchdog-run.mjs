// The quality watchdog's loop. The clock, the wait and the process API come in as arguments; the entry,
// quality-watchdog.mjs, hands in the real ones and exits at once when the worker left before the deadline.
import { readFile } from 'node:fs/promises';
import { atomicLatest } from './quality-check.mjs';
import { killWorker } from './kill-worker.mjs';

const timeout = 5 * 60_000;

async function failUnlessFresh(latest, started, now, error) {
  const report = await readFile(latest, 'utf8').then(JSON.parse).catch(() => null);
  if (!report?.finishedAt || Date.parse(report.finishedAt) < started) await atomicLatest(latest, { ok: false, finishedAt: new Date(now()).toISOString(), error });
}

// Returns 'exited' when the worker is gone before the deadline, 'timeout' once it was killed at the deadline.
export async function watchQuality({ pid, latest, started, now, sleep, processApi }) {
  while (now() - started < timeout) {
    await sleep(1000);
    try { processApi.kill(pid, 0); } catch {
      // Detached POSIX descendants may survive their leader; reap the group too.
      if (processApi.platform !== 'win32') killWorker(pid, undefined, processApi);
      await failUnlessFresh(latest, started, now, 'quality child exited without publishing a report');
      return 'exited';
    }
  }
  killWorker(pid, undefined, processApi);
  await failUnlessFresh(latest, started, now, `quality child exceeded ${timeout / 1000}s and was killed`);
  return 'timeout';
}
