// Browser globals a test file fakes (document, window, localStorage, ...) must not outlive it:
// `bun test` runs every file in one process, so a fake left behind becomes the next file's
// "browser" (i18n's TranslationManager called document.documentElement.setAttribute on the
// appearance tests' bare { documentElement } and failed only in the full run). Call this at the
// top of the file, before the fakes are set, with the runner's after-all hook.
export function restoreGlobalsAfter(names, afterAll) {
  const saved = names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
  afterAll(() => {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  });
}
