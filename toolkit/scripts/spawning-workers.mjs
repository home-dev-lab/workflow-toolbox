// How many files of the process-spawning test project run at once.
// Each of them starts real child processes, so one worker keeps several cores busy: the default is one
// worker per six cores, between two and six. WT_VITEST_SPAWN_WORKERS replaces the default.
const CORES_PER_WORKER = 6
const FEWEST = 2
const MOST = 6

/** @param {{ requested?: string, cores: number, ceiling?: number }} machine */
export function spawningWorkers({ requested, cores, ceiling = Infinity }) {
  const chosen = requested ? Number(requested) : Math.min(MOST, Math.max(FEWEST, Math.floor(cores / CORES_PER_WORKER)))
  if (!Number.isInteger(chosen) || chosen < 1) throw new Error('WT_VITEST_SPAWN_WORKERS must be a positive integer')
  return Math.min(chosen, ceiling)
}
