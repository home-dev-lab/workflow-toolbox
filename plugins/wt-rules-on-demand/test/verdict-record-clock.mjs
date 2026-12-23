// Child scripts of onboarding inherit this preload so incidental timestamps stay synthetic.
const RealDate = Date;
let now = 1790848800000;
globalThis.Date = class extends RealDate {
  constructor(...args) { super(...(args.length ? args : [now++])); }
  static now() { return now++; }
};
