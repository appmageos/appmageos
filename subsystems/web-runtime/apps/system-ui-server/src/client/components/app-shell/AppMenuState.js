// Authored state predicates are evaluated, never inferred from callback source.
export function menuEntryFlags(item = {}) {
  const read = (value, fallback) => {
    try { return typeof value === "function" ? value() : value; }
    catch { return fallback; } // A failed condition must not expose an action.
  };
  return { visible: read(item.visible, false) !== false,
    disabled: Boolean(read(item.disabled, true)), checked: Boolean(read(item.checked, false)) };
}
