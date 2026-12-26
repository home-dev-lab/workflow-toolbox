import { workerData } from 'node:worker_threads';

// Inert when node --test discovers this fixture without a worker invocation.
if (Number.isFinite(workerData?.fakeDateMs)) {
  const RealDate = Date;
  let now = workerData.fakeDateMs;
  const read = () => now++;
  globalThis.Date = class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [read()])); }
    static now() { return read(); }
  };
}
