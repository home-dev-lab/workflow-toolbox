export const FROZEN_NOW_MS = 1_800_000_000_000

class Date extends globalThis.Date {
  constructor(value: string | number = FROZEN_NOW_MS) { super(value) }
  static override now() { return FROZEN_NOW_MS }
}
export { Date as FrozenDate }
