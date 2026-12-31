export function publishTo(reports) {
  return async (_path, report) => { reports.push(report); };
}

export function forbiddenRunner(label) {
  return async () => { throw new Error(`${label} must not reach runner`); };
}

export function acceptingWrite(write) {
  return text => { write(text); return true; };
}
