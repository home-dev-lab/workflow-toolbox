import { beforeEach, afterEach } from 'node:test';

// Install per case; teardown drains background fixture work before restoring globals.
export function fakeDateForTests(drain = async () => {}) {
  const RealDate = Date;
  beforeEach(() => {
    let now = 1790848800000;
    globalThis.Date = class extends RealDate {
      constructor(...args) { super(...(args.length ? args : [now++])); }
      static now() { return now++; }
    };
  });
  afterEach(async () => { try { await drain(); } finally { globalThis.Date = RealDate; } });
}

// Deterministic timestamps, including code that constructs Date without arguments.
export async function withFakeDate(startMs, run) {
  const RealDate = Date;
  let now = startMs;
  const read = () => now++;
  globalThis.Date = class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [read()])); }
    static now() { return read(); }
  };
  try { return await run({ advance: (ms) => { now += ms; }, now: () => now }); }
  finally { globalThis.Date = RealDate; }
}
