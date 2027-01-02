export function queueTimer(timers) {
  return callback => { timers.push(callback); return timers.length; };
}

export function inertChild() {
  return { pid: 44, once() {}, unref() {} };
}

export function recordSignals(signals) {
  return (pid, signal) => signals.push([pid, signal]);
}
