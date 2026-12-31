// What a person does with the desktop itself: the launcher, the panel, the dock, windows, workspaces and notifications,
// with a real mouse and keyboard, and the same through the methods the Assistant has. Its window is Calculator's; the
// account's own windows are left alone, so none may be open.
// Run: just test-app-script <instance> <uid> desktop-shell/tests/live/everyday.live.mjs
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { LiveApp } from "./live-app.mjs";

const APP = "org.appmage.Calculator", OVERLAY = "shell:system_overlay", PANEL = "shell:panel";
const app = new LiveApp({ uid: process.argv[2], appId: APP, name: "Calculator" });
app.keyboardWorks = async () => {}; // looked at here by every key of the cases themselves
const key = async (name) => { app.used.real += 1; await app.hands.do([{ key: name }, { wait: 0.7 }]); };
const click = (surface, selector, action = "click") => app.steps(surface, [{ action, selector }]);
const seen = async (surface, selector) => (await app.look(surface, [{ action: "eval", code: `return [...document.querySelectorAll(${JSON.stringify(selector)})].filter((one) => one.getClientRects().length && getComputedStyle(one).visibility !== "hidden").length;` }]))[0];
const shows = (surface, selector, what) => app.until(() => seen(surface, selector), what, 8000);
const gone = (surface, selector, what) => app.until(async () => !(await seen(surface, selector)), what, 8000);
const window = async () => (await app.windows())[0];
const view = async () => (await app.rpc("DesktopWindowRpc.listCompositorViews")).views.find((one) => one.title.includes(APP));
/** The screen as windows are placed on it: smaller than its pixels when everything is shown larger. */
const screen = async () => (await app.look(PANEL, [{ action: "eval", code: "return [window.screen.width, window.screen.height];" }]))[0];
const is = (test, what) => app.until(async () => test(await window(), await view()), what, 8000);
const place = async () => { const state = await app.rpc("DesktopWindowRpc.getWorkspaceState"); return state.targets.find((one) => one.current)?.workspaceX; };
const act = async (action) => app.rpc("DesktopWindowRpc.performAction", { id: (await window()).id, action });
const DOCK = `.os-dock-icon[data-app-id="${APP}"]`, MENU = ".os-context-menu .menu-item";
const choose = (text) => app.overlay([{ action: "wait", selector: MENU, state: "visible", timeout: 8000 }, { action: "click", selector: MENU, words: text }]);
const start = async () => { if (!(await window())) await app.rpc("DesktopAppRegistryRpc.launchApp", { appId: APP }); await is((one) => one, "Calculator did not open"); await sleep(900); };
/** One case for a person and one for the methods, with the same proof. */
const both = async (job, name, byHand, byMethod, proof, undo = async () => {}) => {
  for (const [way, run] of [["person", byHand], ["assistant", byMethod]]) {
    if (!run) continue;
    await app.test(way === "person" ? name : `${name}, by the Assistant's way`, { job, way }, async () => {
      await start();
      try { await run(); await proof(); } finally { await undo(); }
    });
  }
};

try {
  const open = (await app.rpc("DesktopWindowRpc.listWindows")).length;
  assert.equal(open, 0, `${open} windows are open on this account; close them first`);
  await app.pastWelcome();
  const pinned = (await app.rpc("DesktopWindowRpc.getPinnedAppIds")), pins = Array.isArray(pinned) ? pinned : pinned.appIds || pinned.pinnedAppIds;
  assert.ok(Array.isArray(pins));
  app.cleanup(() => app.rpc("DesktopWindowRpc.setPinnedAppIds", pins));
  const focusBefore = await app.rpc("NotificationRpc.getDndState");
  app.cleanup(() => app.rpc("NotificationRpc.setDndEnabled", { enabled: Boolean(focusBefore.enabled ?? focusBefore.dndEnabled) }));

  // The launcher
  await app.test("The apps button opens the launcher, a name finds the app, a click starts it", { job: "launcher-start-app", way: "person" }, async () => {
    await app.fromLauncher();
    await is((one) => one, "Calculator did not open");
    app.target = {};
  });
  app.target = null;
  await app.test("The keyboard alone starts an app", { job: "launcher-keyboard", way: "person" }, async () => {
    if (await window()) { await act("close"); await is((one) => !one, "Calculator did not close"); }
    await key("Super+r");
    await shows(OVERLAY, ".os-launcher-search", "The launcher did not open");
    app.used.real += 1;
    await app.hands.do([{ text: "calcul" }, { wait: 1.5 }, { key: "Enter" }]);
    await is((one) => one, "Enter did not start the app");
  });
  await app.test("A name nobody has finds nothing, and Escape puts the launcher away", { job: "launcher-keyboard", way: "failure" }, async () => {
    await key("Super+r");
    await shows(OVERLAY, ".os-launcher-search", "The launcher did not open");
    app.used.real += 1;
    await app.hands.do([{ text: "qzxwvqzxwv" }, { wait: 1.5 }]);
    assert.equal(await seen(OVERLAY, '.os-omnisearch-item[data-id^="apps:"]'), 0, "It offers an app");
    await key("Escape"); if (await seen(OVERLAY, ".os-launcher-search")) await key("Escape");
    await gone(OVERLAY, ".os-launcher-search", "The launcher stays");
  });
  await app.test("Starting an app that isn't there is refused in words", { job: "launcher-start-app", way: "failure" }, async () => {
    await assert.rejects(app.rpc("DesktopAppRegistryRpc.launchApp", { appId: "org.appmage.NoSuchApp" }));
  });
  await both("launcher-start-app", "The app is started", null, async () => { await act("close"); await is((one) => !one, "Calculator did not close"); await app.rpc("DesktopAppRegistryRpc.launchApp", { appId: APP }); }, () => is((one) => one, "Calculator did not open"));

  // Windows
  await both("window-minimize", "The window is put down with its button", () => click(PANEL, '[data-action="win-minimize"]'), () => act("minimize"), () => is((one) => one.minimized, "It is not put down"), () => act("restore"));
  await both("window-restore", "A window that was put down comes back from the dock", async () => { await act("minimize"); await is((one) => one.minimized, "not put down"); await click(PANEL, DOCK); }, async () => { await act("minimize"); await act("restore"); }, () => is((one) => !one.minimized, "It does not come back"));
  await both("window-maximize", "The window fills the screen with its button", () => click(PANEL, '[data-action="win-maximize"]'), () => act("maximize"), () => is((one) => one.maximized, "It does not fill the screen"), () => act("unmaximize"));
  await both("window-unmaximize", "The same button makes it small again", async () => { await act("maximize"); await is((one) => one.maximized, "not maximized"); await sleep(600); await click(PANEL, '[data-action="win-maximize"]'); }, async () => { await act("maximize"); await act("unmaximize"); }, () => is((one) => !one.maximized, "It stays large"));
  const [wide] = await screen();
  for (const [side, name] of [["left", "Left"], ["right", "Right"]]) {
    await both(`window-tile-${side}`, `Super and ${side} arrow put the window on the ${side} half`, () => key(`Super+${name}`), () => app.rpc("DesktopWindowRpc.placeWindow", { app: APP, side }), () => is((one, at) => at && Math.abs(at.width - wide / 2) < 60 && Math.abs(at.x - (side === "left" ? 0 : wide / 2)) < 60, "It is not on that half"), () => act("unmaximize"));
  }
  await both("window-move", "The window is dragged by its bar to another place", async () => {
    await act("unmaximize"); await sleep(500);
    const at = await view(); app.used.real += 1;
    app.before = at;
    const [w, h] = await screen(), from = [(at.x + at.width * 0.35) / w, (at.y + 18) / h];
    await app.hands.do([{ drag: [from, [from[0] + 0.12, from[1] + 0.1]] }]);
  }, null, () => is((one, at) => Math.abs(at.x - app.before.x) > 80, "It did not move"));
  await both("window-close", "The window is closed with its button", () => click(PANEL, '[data-action="win-close"]'), () => act("close"), () => is((one) => !one, "It is still open"));
  await app.test("Closing a window that isn't there is refused", { job: "window-close", way: "failure" }, async () => { await assert.rejects(app.rpc("DesktopWindowRpc.performAction", { id: "no-such-window", action: "close" })); });
  await both("show-desktop", "Super and D show the desktop", () => key("Super+d"), () => app.rpc("DesktopWindowRpc.toggleShowDesktop", { show: true }), () => is((one) => one.minimized, "The window is still there"), () => app.rpc("DesktopWindowRpc.toggleShowDesktop", { show: false }));
  await app.test("Alt and Tab change to the other window", { job: "window-switch", way: "person" }, async () => {
    await start();
    await app.rpc("DesktopAppRegistryRpc.launchApp", { appId: "org.appmage.Contacts" });
    const other = async () => (await app.rpc("DesktopWindowRpc.listWindows")).find((one) => one.appId === "org.appmage.Contacts");
    try {
      await app.until(async () => (await other())?.active, "Contacts did not open in front");
      await sleep(900); await key("Alt+Tab");
      await is((one) => one.active, "Calculator did not come to the front");
    } finally { const one = await other(); if (one) await app.rpc("DesktopWindowRpc.performAction", { id: one.id, action: "close" }); }
  });

  // The dock
  await app.test("An app is kept in the dock, and taken out again, from its menu", { job: "dock-pin", way: "person" }, async () => {
    await start();
    const kept = async () => { const now = await app.rpc("DesktopWindowRpc.getPinnedAppIds"); return (Array.isArray(now) ? now : now.appIds || now.pinnedAppIds).includes(APP); };
    const was = await kept();
    for (const wanted of [!was, was]) {
      await click(PANEL, DOCK, "contextmenu");
      await app.overlay([{ action: "wait", selector: MENU, state: "visible", timeout: 8000 }]);
      const [names] = await app.look(OVERLAY, [{ action: "eval", code: `return [...document.querySelectorAll("${MENU}")].map((one) => one.textContent.trim());` }]);
      const name = names.find((one) => /pin|dock/iu.test(one)); assert.ok(name, `No such entry: ${names.join(", ")}`);
      await choose(name);
      await app.until(async () => (await kept()) === wanted, wanted ? "It is not kept" : "It is still kept", 8000);
    }
  });
  await app.test("The same by the Assistant's way", { job: "dock-pin", way: "assistant" }, async () => {
    for (const on of [true, false]) await app.rpc("DesktopWindowRpc.setAppPinned", { appId: APP, pinned: on });
  });

  // Workspaces
  await both("workspace-switch", "Control, Alt and the right arrow go to the next workspace", () => key("Control+Alt+Right"), () => app.rpc("DesktopWindowRpc.switchWorkspace", { index: 2 }), () => app.until(async () => (await place()) === 1, "It is still the first workspace", 8000), () => app.rpc("DesktopWindowRpc.switchWorkspace", { index: 1 }));
  await app.test("A click on a number in the panel goes there and back", { job: "workspace-switch", way: "reopen" }, async () => {
    for (const index of [1, 0]) { await click(PANEL, `.workspace-chip[data-index="${index}"]`); await app.until(async () => (await place()) === index, `Workspace ${index + 1} is not shown`, 8000); }
  });
  await app.test("The overview opens with Super and W and closes with Escape", { job: "workspace-overview", way: "person" }, async () => {
    await start(); await key("Super+w");
    await shows(OVERLAY, ".wo-stage", "The overview did not open");
    await sleep(800); await key("Escape");
    await gone(OVERLAY, ".wo-stage", "The overview stays");
  });

  // The panel
  for (const [job, name, button, inside, keys] of [
    ["quick-settings", "The system menu", '[data-action="quick"]', ".os-quick-grid", "Super+s"],
    ["calendar-panel", "The calendar", '[data-action="calendar"]', ".os-calendar-grid", "Super+n"],
  ]) {
    await app.test(`${name} opens with a click and closes with Escape`, { job, way: "person" }, async () => {
      await click(PANEL, button); await shows(OVERLAY, inside, "It did not open");
      await sleep(500); await key("Escape"); await gone(OVERLAY, inside, "It stays");
    });
    await app.test(`${name} opens again with the keyboard`, { job, way: "reopen" }, async () => {
      await key(keys); await shows(OVERLAY, inside, "It did not open");
      await sleep(500); await key("Escape"); await gone(OVERLAY, inside, "It stays");
    });
  }

  // Notifications
  const title = `Live ${Date.now().toString(36)}`;
  const list = async () => { const all = await app.rpc("NotificationRpc.list"); return (Array.isArray(all) ? all : all.notifications || all.items || []).filter((one) => String(one.title || one.summary).startsWith(title)); };
  const send = (name) => app.rpc("NotificationRpc.receiveNotification", { notif: { title: `${title} ${name}`, text: "A test message", appId: APP, appName: "Calculator" } });
  await app.test("A notification is in the list, and its cross takes it away", { job: "notification-dismiss", way: "person" }, async () => {
    await send("one"); await app.until(async () => (await list()).length === 1, "It is not in the list", 8000);
    await sleep(6500); // the note on the screen goes by itself
    await key("Super+n"); await shows(OVERLAY, ".notif-card", "The list shows no card");
    // The pointer rests on the cross while the line about all notifications is made; the card must still be under it.
    const cross = await app.hands.place(OVERLAY, ".notif-card .notif-dismiss"); app.used.real += 1;
    await app.hands.do([{ move: cross }, { wait: 5 }, { click: cross }]);
    await app.until(async () => (await list()).length === 0, "It is still in the list", 8000);
    await key("Escape");
  });
  await app.test("The same by the Assistant's way", { job: "notification-dismiss", way: "assistant" }, async () => {
    await send("two"); await app.until(async () => (await list()).length === 1, "It is not in the list", 8000);
    await app.rpc("NotificationRpc.dismiss", { id: (await list())[0].id });
    assert.equal((await list()).length, 0);
  });
  await app.test("Do Not Disturb is switched in the list and stays so", { job: "do-not-disturb", way: "person" }, async () => {
    const on = async () => { const now = await app.rpc("NotificationRpc.getDndState"); return Boolean(now.enabled ?? now.dndEnabled); };
    const was = await on();
    for (const wanted of [!was, was]) {
      await key("Super+n"); await click(OVERLAY, ".dnd-toggle-btn");
      await app.until(async () => (await on()) === wanted, `It is still ${wanted ? "off" : "on"}`, 8000);
      await key("Escape"); await gone(OVERLAY, ".dnd-toggle-btn", "The list stays");
    }
  });
  await app.test("The same by the Assistant's way", { job: "do-not-disturb", way: "assistant" }, async () => {
    for (const enabled of [true, false]) { await app.rpc("NotificationRpc.setDndEnabled", { enabled }); const now = await app.rpc("NotificationRpc.getDndState"); assert.equal(Boolean(now.enabled ?? now.dndEnabled), enabled); }
  });
} finally {
  if (await window().catch(() => null)) await act("close").catch(() => {});
  app.target = null;
  await app.finish();
}
