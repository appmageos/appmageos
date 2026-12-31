// How the desktop, the lock screen and the sign-in look where a script can only judge half and a picture shows the
// rest. Every picture goes to the run's folder, also when nothing failed: look at each one.
// Run: just test-app-script <instance> <uid> desktop-shell/tests/live/desktop-looks.live.mjs
//   with a signed-in person's uid: the desktop's right-click menu, then the lock screen, which stays locked.
//     Afterwards: just instance unlock --instance <instance> --user <name>
//   with the greeter's uid, while nobody is signed in: the sign-in page.
import assert from "node:assert/strict";
import { LiveApp } from "./live-app.mjs";

const uid = process.argv[2];
const app = new LiveApp({ uid, appId: "org.appmage.Desktop", name: "Desktop" });
app.target = {}; // the desktop is no window: nothing is opened or closed here
app.close = async () => { app.target = null; };

const surfaces = async () => JSON.stringify(await app.cli(["ui", "surfaces"]));
const signedOut = /"login"/u.test(await surfaces());

/** Caps Lock on, one letter, whatever is to be looked at, a picture; then both undone. */
const withCapsLock = async (x, y, name, look = async () => {}) => {
  await app.realKeys(x, y, "^a");
  try {
    await app.failurePicture(name); // the engine's own second sign is only on the picture
    await look();
  } finally { await app.realKeys(x, y, "^<"); } // Caps Lock first: pressed as the last key it can stay on
};

if (signedOut) {
  await app.test("Caps Lock is shown by one sign on the sign-in page", { job: "sign-in", way: "person" }, async () => {
    const field = 'input[type="password"]';
    await app.steps("login", [{ action: "wait", selector: field, state: "visible", timeout: 20_000 }]);
    const [at] = await app.steps("login", [{ action: "eval", code: `const b = document.querySelector('${field}').getBoundingClientRect(); return [(b.x + b.width * 0.7) / innerWidth, (b.y + b.height / 2) / innerHeight];` }]);
    await withCapsLock(at[0], at[1], "caps-lock-sign-in", async () => {
      const [signs] = await app.steps("login", [{ action: "eval", code: 'return [...document.querySelectorAll(".caps-lock-indicator")].filter((sign) => sign.getClientRects().length).length;' }]);
      assert.equal(signs, 1, "The page shows its own sign once");
    });
  });
} else {
  await app.test("An entry that can't be used looks that way in the desktop's right-click menu", { job: "right-click-menu", way: "person" }, async () => {
    await app.rpc("ClipboardRpc.clear", {}); // Paste is for copied files
    await app.steps("desktop", [{ action: "contextmenu", x: 500, y: 400 }]);
    const [entries] = await app.overlay([
      { action: "wait", selector: ".os-context-menu .menu-item", state: "visible", timeout: 10_000 },
      { action: "eval", code: 'return [...document.querySelectorAll(".os-context-menu .menu-item")].map((item) => ({ text: item.textContent.trim(), disabled: item.disabled === true, opacity: Number(getComputedStyle(item).opacity) }));' },
    ]).then((values) => values.slice(1));
    await app.failurePicture("right-click-menu");
    await app.rpc("DesktopWindowRpc.dismissTransientSurface", { lane: "interactive", component: "context_menu", reason: "test-ended" });
    const off = entries.filter((item) => item.disabled);
    assert.ok(off.length, `Nothing in the menu is disabled (files are on the clipboard?): ${entries.map((item) => item.text).join(", ")}`);
    for (const item of off) assert.ok(item.opacity < 0.7, `${item.text} is disabled and looks usable`);
    for (const item of entries.filter((entry) => !entry.disabled)) assert.equal(item.opacity, 1, item.text);
  });
  await app.test("The screen doesn't flash when it locks", { job: "lock-screen", way: "person" }, async () => {
    const seen = [await app.brightness()];
    const locking = app.rpc("SystemRpc.lockSession", {});
    for (const end = Date.now() + 8000; Date.now() < end;) seen.push(await app.brightness());
    await locking;
    const brightest = Math.max(...seen);
    assert.ok(seen.length > 20, `Only ${seen.length} pictures in 8 seconds, too few to see a flash`);
    assert.ok(brightest < Math.max(0.6, seen[0] + 0.1), `The screen became ${Math.round(brightest * 100)} % bright, ${Math.round(seen[0] * 100)} % before`);
  });
  app.notRun("Caps Lock is shown by one sign on the lock screen", { job: "lock-screen", way: "person" }, "A script types nothing on a locked screen: a made-up word counts as a wrong password");
}
await app.finish();
