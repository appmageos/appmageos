/**
 * Resolves once what the page has just changed was drawn (two animation frames), or after `withinMs`.
 *
 * A page that is covered or hidden gets no animation frames, sometimes for good. Whoever waits for a frame alone
 * then waits forever, with every lock it holds: the system overlay never opened again until the next sign-in.
 */
export function painted({ withinMs = 200, win = globalThis } = {}) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, withinMs);
    const raf = typeof win.requestAnimationFrame === "function" ? win.requestAnimationFrame.bind(win) : null;
    raf?.(() => raf(() => { clearTimeout(timer); resolve(); }));
  });
}
