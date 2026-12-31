// A screen lock for tests, as DesktopWindowService answers it: set(true | false | null) changes it (null: not read).
export function screenLock(state = false) {
  const listeners = new Set();
  return {
    isSessionLocked: async () => state === true,
    sessionLockKnown: () => state !== null,
    onSessionLock(listener) { listeners.add(listener); listener(state); return () => listeners.delete(listener); },
    set(next) { state = next; for (const listener of [...listeners]) listener(state); },
  };
}
