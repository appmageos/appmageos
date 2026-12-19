// Test-only same-origin storage cleanup. Called inside a generation-locked
// diagnostic, never a production app/API or a blanket profile restoration.
export function restoreOwnedTabStorage(storage, { key, before, ownedValue }) {
  if (typeof key !== "string" || !key || ![before, ownedValue].every(value => value === null || typeof value === "string")) {
    throw new Error("INVALID_STORAGE_FIXTURE");
  }
  const current = storage.getItem(key);
  if (current === before) return { restored: true, unchanged: true };
  if (current !== ownedValue) throw new Error("OWNED_STATE_CHANGED: saved tabs changed during the test");
  if (before === null) storage.removeItem(key);
  else storage.setItem(key, before);
  if (storage.getItem(key) !== before) throw new Error("STORAGE_RESTORE_FAILED");
  return { restored: true, unchanged: false };
}
