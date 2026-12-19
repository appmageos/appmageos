import { randomUUID } from "node:crypto";

// A launch owns exactly one transient card. Fast launches need no overlay.
export async function withBoxLaunch(server, name, execute) {
  const id = randomUUID();
  const emit = (state, error) => server?.io?.emit?.("box-launch-status", { id, name, state, error });
  let shown = false;
  const timer = setTimeout(() => { shown = true; emit("starting"); }, 250);
  try {
    const result = await execute();
    if (shown) emit("ready");
    return result;
  } catch (error) {
    emit("failed", error.message);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export function launchBoxWindow(server, provider, appId, name, open) {
  return withBoxLaunch(server, name, async () => {
    const identities = await open();
    const windows = await server.getService("DesktopWindowService");
    await windows.waitForApplicationWindow(identities);
    return { success: true, provider, appId, windowObserved: true };
  });
}
