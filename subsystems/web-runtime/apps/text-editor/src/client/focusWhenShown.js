/**
 * Gives a new editor the keyboard as soon as its container has a size. When the window opens the container is not in
 * the page yet, and the first size report can be zero: that one is waited out.
 */
export function focusWhenShown(container, focus) {
  requestAnimationFrame(() => {
    if (container.offsetHeight > 0) { focus(); return; }
    const sizes = new ResizeObserver(() => {
      if (!(container.offsetHeight > 0)) return;
      sizes.disconnect();
      requestAnimationFrame(focus);
    });
    sizes.observe(container);
  });
}
