import { OsMachinesApp } from "../../src/client/components/OsMachinesApp.js";

// Host-only fixture: real constructor/helper fields, no stylesheet DOM needed.
// Restore the exact descriptor so test setup cannot add an accidental override.
export function constructMachines(config = {}) {
  const prior = Object.getOwnPropertyDescriptor(OsMachinesApp.prototype, "applyStyles");
  Object.defineProperty(OsMachinesApp.prototype, "applyStyles", { configurable: true, value() {} });
  try { return new OsMachinesApp({ appClient: null, ...config }); }
  finally {
    if (prior) Object.defineProperty(OsMachinesApp.prototype, "applyStyles", prior);
    else delete OsMachinesApp.prototype.applyStyles;
  }
}
