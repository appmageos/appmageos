// The launcher takes the keyboard at its first opening after the desktop's pages were loaded again (a language change
// and a frozen shell do that). It took no key there: the reloaded page hid the overlay that must stay mapped.
// Run: just test-app-script <instance> <uid> desktop-shell/tests/live/launcher-after-reload.live.mjs
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { LiveApp } from "./live-app.mjs";

const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Desktop", name: "Desktop" });
app.target = {}; // the desktop is no window: nothing is opened or closed here
app.close = async () => { app.target = null; };

const OVERLAY = "shell:system_overlay", FIELD = ".os-launcher-search", { hands } = app;

for (const round of [1, 2, 3]) {
  await app.test(`The launcher takes what is typed right after a reload of the desktop, ${round}`, { job: "launcher-open", way: "person", input: "real" }, async () => {
    await app.rpc("SystemRpc.reloadTarget", { target: "all" });
    await sleep(9000); // the desktop, the panel and the overlay load again
    await hands.do([{ click: await hands.place("shell:panel", '[data-action="launcher"]') }]);
    await hands.do([{ click: await hands.place(OVERLAY, FIELD) }, { text: "ca" }, { wait: 0.5 }]);
    const [typed] = await app.look(OVERLAY, [{ action: "eval", code: `return document.querySelector("${FIELD}").value;` }]);
    await app.rpc("DesktopWindowRpc.dismissTransientSurface", { lane: "interactive", component: "launcher", reason: "test" });
    assert.equal(typed, "ca", "The search field got the keys");
  });
}
await app.finish();
