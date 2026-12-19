// Each Settings test file gets its own browser globals (document, window, …). `bun test tests` runs
// every file in one process: a stub one file left behind, or one kept with `||=`, became the next
// file's document or window (a bare {} window without addEventListener, a document whose
// createElement didn't escape), so tests that pass alone failed together. Install a file's globals
// with ownGlobals at its top; they are put back as they were when that file's tests end.
import { after } from "node:test";

export function ownGlobals(values) {
  const saved = Object.keys(values).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  for (const [key, value] of Object.entries(values)) {
    Object.defineProperty(globalThis, key, { value, writable: true, configurable: true, enumerable: true });
  }
  const restore = () => {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  };
  after(restore);
  return restore;
}
