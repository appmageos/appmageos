// On a live start the installer's window opens by itself. It takes several seconds of processor time, so it starts after
// the desktop is drawn, not beside it. The services that nobody waits for do the same there; on an installed system they
// start with the panel.
import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import path from "node:path";
import OSDesktopInitService from "../src/server/services/OSDesktopInitService.js";

async function started({ isLive = async () => true } = {}) {
  const seen = [];
  let connected;
  const services = {
    PtySessionService: { registerSocket() {} },
    DesktopAppRegistryService: { refresh: async () => {}, getApps: () => [], launchApp: async (id) => { seen.push(id); } },
    "org.appmage.Installer::InstallerService": { claimTryOrInstall: async () => { seen.push("claimed"); return { show: true }; } },
    OSIdentityService: { requireCurrentUser: () => ({ home: "/nonexistent", uid: 1000 }) },
  };
  const appServer = {
    io: { on(event, handler) { if (event === "connection") connected = handler; }, emit() {} },
    getFileServer: () => ({ registerHandler() {} }),
    getAppCodeRoot: () => path.resolve(import.meta.dir, "../src/server"),
    getEventManager: () => ({ local: { on() {} } }),
    isDevelopment: () => true,
    getService: async (name) => { if (name === "RootInteractionService") seen.push("questions of the system"); return services[name] ?? {}; },
    startDeferredServices: () => { seen.push("other services"); },
  };
  const service = new OSDesktopInitService(appServer, { isLive });
  const getuid = process.getuid;
  process.getuid = () => 0; // the folders of the account running the test are left alone
  try { await service.initialize(); } finally { process.getuid = getuid; }
  const socket = new EventEmitter();
  const opened = connected(socket);
  await Bun.sleep(20);
  return { service, socket, seen, opened };
}

test("the installer and the other services start after the desktop's first painted frame", async () => {
  const { service, socket, seen, opened } = await started();
  await opened; // the page's requests on this connection wait for the handler, so it never waits for the page
  socket.emit("boot:mark", { surface: "panel", name: "first-paint" });
  await Bun.sleep(20);
  // Permission questions don't wait for the desktop.
  expect(seen).toEqual(["questions of the system"]);
  seen.length = 0;
  // A claim of the installer counts once per boot: made too early, a restart would lose the window
  socket.emit("boot:mark", { surface: "desktop", name: "first-paint" });
  await Bun.sleep(20);
  expect(seen).toEqual(["other services", "claimed", "org.appmage.Installer"]);
  expect(await service.desktopPainted({ deadlineMs: 0 })).toBe(true);
});

test("the other services wait for the panel too when the desktop is drawn first", async () => {
  const { socket, seen } = await started();
  socket.emit("boot:mark", { surface: "desktop", name: "first-paint" });
  await Bun.sleep(20);
  expect(seen).not.toContain("other services");
  socket.emit("boot:mark", { surface: "panel", name: "first-paint" });
  await Bun.sleep(20);
  expect(seen).toContain("other services");
});

test("on an installed system the other services start with the panel, once", async () => {
  // Not knowing counts as installed.
  for (const isLive of [async () => false, async () => { throw new Error("unknown"); }]) {
    const { socket, seen } = await started({ isLive });
    socket.emit("boot:mark", { surface: "panel", name: "first-paint" });
    await Bun.sleep(20);
    expect(seen).toContain("other services");
    socket.emit("boot:mark", { surface: "desktop", name: "first-paint" });
    await Bun.sleep(20);
    expect(seen.filter((name) => name === "other services")).toHaveLength(1);
  }
});

test("a desktop that is never drawn doesn't keep the installer away", async () => {
  const { service } = await started();
  expect(await service.desktopPainted({ deadlineMs: 5 })).toBe(false);
});
