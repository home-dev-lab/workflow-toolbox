/** The worker owns its snapshot; published records are observations, never authority. */
export function createLaneWorkerState(baseState, stateFile, writeJsonAtomic) {
  let currentState = baseState
  const writeState = (extra) => {
    currentState = { ...currentState, ...extra }
    writeJsonAtomic(stateFile, currentState)
    return true
  }
  return { current: () => currentState, writeState }
}
