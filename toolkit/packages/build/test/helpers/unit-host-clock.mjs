export const NOW = Date.UTC(2026, 0, 15, 12)
const RealDate = Date

export function fixedDate(now) {
  return class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [now()])) }
    static now() { return now() }
  }
}
