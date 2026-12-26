// Pure state only: host API calls must remain in hooks.js.
// Rule sets already read, shared by every context of this module instance. The key is the snapshot of the caller's OWN
// scan (each rule file's path, modification time and size, and its change time and file id where the host gives them),
// and a reading depends on nothing else: a caller can only be handed the set its own scan describes, whatever project,
// profile or edit another caller has seen.
const MAX_KEPT = 8;
const emptyStore = () => ({ kept: new Map(), readings: new Map() });
let store = emptyStore();

export function resetSharedRules() { store = emptyStore(); }

export function keptRules(snapshot) {
  const rules = store.kept.get(snapshot);
  if (rules) keep(store, snapshot, rules);
  return rules;
}
export const pendingReading = (snapshot) => store.readings.get(snapshot);

// The least recently used set leaves first.
function keep({ kept }, snapshot, rules) {
  kept.delete(snapshot);
  kept.set(snapshot, rules);
  if (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value);
}

// `reading` settles to { rules, complete }. Only a complete one is kept. It writes to the store it started in, so one
// that outlives a reset reaches nobody, and it never removes a newer reading of the same snapshot.
export function shareReading(snapshot, reading) {
  const own = store;
  own.readings.set(snapshot, reading);
  const leave = () => { if (own.readings.get(snapshot) === reading) own.readings.delete(snapshot); };
  reading.then(({ rules, complete }) => { leave(); if (complete) keep(own, snapshot, rules); }, leave);
}
