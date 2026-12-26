// Pure state only: host API calls must remain in hooks.js.
// The host skips a hook that outruns its own time budget (10 s; 40 s in a build with no JIT), and the tool call then goes
// through without its rules. Waiting on work ANOTHER call started spends that budget, so all such waits of one call
// share one allowance. The hook's own `next` and `$` calls are free and are not counted here.
const CALL_WAIT_MS = 6_000;
// Every other wait leaves this much to the last one, the agent-type lookup: slow bookkeeping never turns a waiver into a refusal.
export const LOOKUP_SHARE_MS = 2_000;
// What the hook keeps for its own work when the host tells how much of the budget is left.
const BUDGET_MARGIN_MS = 2_000;
export const LATE = Symbol('late');

// One per event. `books`: the bookkeeping this event started and that has not ended. `dropped`: the host no longer wants this call's answer, so nothing in it reaches the model.
export const newCall = (budgetLeft) => ({ left: CALL_WAIT_MS, budgetLeft, dropped: false, claims: [], books: new Set() });

function spareBudget(call) {
  try {
    const left = call.budgetLeft();
    return Number.isFinite(left) ? left - BUDGET_MARGIN_MS : Infinity;
  } catch { return Infinity; }
}
export const budgetSpent = (call) => spareBudget(call) <= 0;
export const waitLeft = (call, share = LOOKUP_SHARE_MS) => Math.max(0, Math.floor(Math.min(call.left - share, spareBudget(call))));
export function spend(call, ms) { call.left -= Math.max(0, ms); }

// What a call marked as served is taken back when its answer is dropped, unless something newer replaced the mark.
export function noteClaim(call, served, name, state) {
  call.claims.push({ served, name, before: served.get(name), state });
  served.set(name, state);
}
export function dropCall(call) {
  call.dropped = true;
  for (const { served, name, before, state } of call.claims.splice(0).reverse()) {
    if (served.get(name) !== state) continue;
    if (before) served.set(name, before);
    else served.delete(name);
  }
}
