// Settings, pages an administrator unlocks: Login Screen, Users and Printers, and a look at Updates. Everything is made for
// this run: an account that is deleted again with its data, and a printer that is a program on this computer and prints into a folder.
// Nobody is logged out and no update is started. Run as root on a test machine, with somebody (or the runner) for the password:
// just test-app-script <instance> <uid> settings/tests/live/login-and-users.live.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, readdir, rm, rmdir, stat } from "node:fs/promises";
import path from "node:path";
import { LiveApp } from "./live-app.mjs";
import { answerQuestion, keepFile, noQuestions, run, said, steps } from "../helpers/administrator-steps.js";

const uid = process.argv[2], app = new LiveApp({ uid, appId: "org.appmage.Settings", name: "Settings" });
const { shown, click, page, unlock, reads } = steps(app);
const PORT = 18_631; // of the made-up printer
const NAME = `live${Date.now().toString(36)}`;

// ---- What is there before ----
const STATE = "/var/lib/appmage", PICTURES = `${STATE}/wallpaper`, REMOVED = `${STATE}/removed-accounts`, RETIRED = "/home/.retired", AUTOLOGIN = "/var/lib/appmage/config/autologin.json";
const greeter = () => app.rpc("OSConfigurationRpc.getGreeterSettings");
const login = async () => JSON.stringify([await greeter(), (await app.rpc("WallpaperRpc.getWallpapers")).loginConfig ?? null, (await readdir(PICTURES)).sort()]);
const people = async () => (await said("getent", "passwd")).split("\n").filter((line) => { const id = Number(line.split(":")[2]); return id >= 1000 && id < 65000; }).sort().join("\n");
const printers = async () => (await said("lpstat", "-v")) || "";
const [, , , , , home] = (await said("getent", "passwd", uid)).trim().split(":"), choices = path.join(home, ".cups"), hadChoices = Boolean(await stat(choices).catch(() => null));
const before = { retired: Boolean(await stat(RETIRED).catch(() => null)), removed: (await readdir(REMOVED).catch(() => [])).sort(), login: await login(), people: await people(), printers: await printers(), updates: JSON.stringify(await app.rpc("UpdateRpc.getPreferences")) };
const back = [await keepFile(path.join(STATE, "greeter.json")), await keepFile(path.join(PICTURES, "wallpaper-state.json")), await keepFile(AUTOLOGIN), await keepFile(path.join(choices, "lpoptions"))];
await noQuestions(app);
app.cleanup(() => noQuestions(app));
app.cleanup(async () => {
  for (const put of back) await put();
  if (!hadChoices) await rm(choices, { recursive: true, force: true });
  assert.equal(await login(), before.login, "The login screen's settings are not as before");
});

const account = async () => (await said("getent", "passwd", NAME))?.trim().split(":") || null;
/** What the system keeps about its home: until somebody signs in, the list of accounts names only "/". */
const homed = async () => JSON.parse((await said("homectl", "inspect", NAME, "--json=short")) || "null");
/** Name, number and home of the account this script made. Nothing is removed unless all three are still the same. */
let made = null;
const stillMine = async () => { const now = await account(); return Boolean(made && now && now[0] === NAME && now[2] === made.uid && (await homed())?.imagePath === made.home); };
const administrators = async () => ((await said("getent", "group", "wheel")) || "").trim().split(":")[3]?.split(",") || [];
app.cleanup(async () => {
  if (await account()) {
    assert.ok(await stillMine(), `${NAME} is not the account this script made; it stays`);
    await run("homectl", ["remove", NAME]);
  }
  // Deleting on the page keeps the data (in .retired folders) with a record of it; the data of this account goes too.
  for (const file of await readdir(REMOVED).catch(() => [])) {
    if (!file.endsWith(".json") || before.removed.includes(file)) continue;
    const { username, target, ...record } = JSON.parse(await readFile(path.join(REMOVED, file), "utf8"));
    if (username !== NAME || !made || String(record.uid) !== made.uid || !/^[0-9a-f-]+$/u.test(target)) continue;
    await run("btrfs", ["subvolume", "delete", path.join(RETIRED, target)]);
    // Data kept elsewhere under this name would be listed again as an account without a record.
    for (const kept of ["containers", "linked-logins", "machines", "machines/users"].map((folder) => path.join(STATE, folder, ".retired")))
      for (const name of await readdir(kept).catch(() => [])) if (name.startsWith(target)) await rm(path.join(kept, name), { recursive: true });
    await rm(path.join(REMOVED, file));
  }
  if (!before.retired) await rmdir(RETIRED).catch(() => {});
  assert.equal(await people(), before.people, "The accounts are not as before");
  assert.deepEqual((await readdir(REMOVED).catch(() => [])).sort(), before.removed, "Records of deleted accounts are left");
  assert.deepEqual((await readdir("/home")).filter((name) => name.startsWith(NAME)), [], "The account's folder is still there");
});

let device;
app.cleanup(async () => {
  const printer = (await said("lpstat", "-v", NAME)) || "";
  if (printer) {
    assert.ok(printer.includes(` ${NAME}:`) && printer.includes(`localhost:${PORT}`), `${NAME} is not the printer this script made; it stays`);
    await run("lpadmin", ["-x", NAME]);
  }
  device?.kill();
  assert.equal(await printers(), before.printers, "The printers are not as before");
});

const card = `.user-account-card[data-username="${NAME}"]`;
const openCard = async () => { if (!await shown(`return document.querySelector(${JSON.stringify(card)})?.classList.contains("is-expanded") ?? null;`)) await click(`${card} .btn-toggle-user`); };

try {
  // ---- Login screen ----
  let colour;
  await app.test("A person chooses a colour behind the login screen", { job: "login-screen-wallpaper", way: "person" }, async () => {
    await app.openFromLauncher();
    await unlock("greeter");
    await click('.bg-type-tab[data-type="color"]');
    colour = await shown(`return [...document.querySelectorAll("#bg-panel-color-login .preset-color")].map((b) => b.dataset.val).find((v) => v !== ${JSON.stringify((await greeter()).wallpaper ?? "")});`);
    await click(`#bg-panel-color-login .preset-color[data-val="${colour}"]`);
    await app.until(async () => (await greeter()).wallpaper === colour, "The login screen doesn't have the colour");
  });
  await app.test("A person takes sign out, restart and shut down off the lock screen", { job: "login-screen-lock-actions", way: "person" }, async () => {
    const now = (await greeter()).lockScreenActions !== false;
    await app.person([{ action: "check", selector: "#greeter-lock-actions-toggle", value: !now }]);
    await app.until(async () => ((await greeter()).lockScreenActions !== false) === !now, "The choice was not kept");
    assert.equal((await greeter()).wallpaper, colour, "The picture changed with it");
  });
  const locked = (await app.rpc("SystemRpc.getMyAccount")).managedByHomed === true && !before.people.includes("\n");
  if (!locked) app.notRun("Automatic login for a home that opens only with the password", { job: "login-screen-automatic-login-on", way: "failure" }, "An account on this computer has a home that opens without a password");
  else await app.test("Automatic login is refused: the home opens only with the password", { job: "login-screen-automatic-login-on", way: "failure" }, async () => {
    const [off, note] = await shown('return [document.querySelector("#greeter-autologin-toggle").disabled, Boolean(document.querySelector("#greeter-autologin-none")?.getClientRects().length)];');
    assert.deepEqual([off, note], [true, true], "The page offers it, or doesn't say why not");
    // Asked all the same, as a page with older information would: root refuses it, and the page says why.
    await app.person([{ action: "eval", code: 'const box = document.querySelector("#greeter-autologin-toggle"); box.disabled = false; box.checked = true; box.dispatchEvent(new Event("change", { bubbles: true })); return true;' }]);
    await reads("This account can't log in automatically: its home folder opens only with the password.");
    assert.equal(JSON.parse(await readFile(AUTOLOGIN, "utf8").catch(() => "{}")).enabled === true, false, "It is on");
    assert.ok(!(await readFile("/etc/greetd/config.toml", "utf8")).includes("[initial_session]"), "The next start would log in");
    await page("users"); await page("greeter");
    assert.equal(await shown('return document.querySelector("#greeter-autologin-toggle").checked;'), false, "The page shows it as on");
  });
  await app.test("Without an administrator the login screen stays as it is", { job: ["login-screen-wallpaper", "login-screen-lock-actions", "login-screen-automatic-login-on", "login-screen-automatic-login-off"], way: "failure" }, async () => {
    const now = await login();
    for (const [method, input] of [["WallpaperRpc.saveBackgroundSettings", { target: "login", config: { type: "color", value: "#123456" } }], ["OSConfigurationRpc.saveGreeterSettings", { settings: { lockScreenActions: true } }], ["SystemRpc.disableAutologin", {}]])
      await assert.rejects(app.rpc(method, input), undefined, `${method} needs no administrator`);
    assert.equal(await login(), now);
  });
  app.notRun("Automatic login on and off", { job: ["login-screen-automatic-login-on", "login-screen-automatic-login-off"], way: "person" }, "It needs an account whose home opens without a password, and a new start of the computer");

  // ---- Users ----
  const password = randomBytes(18).toString("base64url"); // of the account that is erased again; it is written nowhere
  const fill = (name, word, realName) => app.person([["#new-username", name], ["#new-realname", realName], ["#new-password", word]].map(([selector, value]) => ({ action: "type", selector, value })));
  await app.test("An account without a password, or with an impossible name, is not made", { job: "users-add", way: "failure" }, async () => {
    assert.equal(await page("users"), "ready");
    await click("#btn-show-add-user");
    for (const [name, word] of [[NAME, ""], ["Not A Name", password]]) {
      await fill(name, word, "Live check");
      await click("#btn-submit-add-user");
      await app.until(() => shown('return document.querySelector("#add-user-error").textContent.trim();'), `Nothing is said about "${name}"`);
    }
    assert.equal(await people(), before.people);
  });
  await app.test("A person adds an account", { job: "users-add", way: "person" }, async () => {
    await fill(NAME, password, "Live check");
    await click("#btn-submit-add-user");
    const [, , number] = await app.until(account, "The account was not made", 120_000), folder = (await homed())?.imagePath;
    assert.ok(!before.people.split("\n").some((line) => line.split(":")[2] === number), "Its number was somebody else's");
    assert.equal(folder, `/home/${NAME}.homedir`);
    made = { uid: number, home: folder };
    await app.until(() => shown(`return Boolean(document.querySelector(${JSON.stringify(card)}));`), "The list doesn't show it");
    assert.equal((await account())[4].split(",")[0], "Live check");
    assert.ok(!(await administrators()).includes(NAME));
  });
  await app.test("The list shows every account", { job: "users-list", way: "person" }, async () => {
    const listed = await shown('return [...document.querySelectorAll(".user-account-card")].map((c) => c.dataset.username).sort();');
    assert.deepEqual(listed, (await people()).split("\n").map((line) => line.split(":")[0]).sort());
  });
  await app.test("A person changes its name", { job: "users-edit-profile", way: "person" }, async () => {
    await openCard();
    await app.person([{ action: "type", selector: `${card} .edit-realname`, value: "Live check two" }, { action: "click", selector: `${card} .btn-save-profile` }]);
    await app.until(async () => (await account())[4].split(",")[0] === "Live check two", "The name was not kept", 60_000);
  });
  await app.test("A person makes it an administrator and takes it back", { job: "users-make-administrator", way: "person" }, async () => {
    for (const wanted of [true, false]) {
      await openCard();
      await click(`${card} .btn-user-privilege`);
      await answerQuestion(app, wanted ? "an administrator?" : "a standard user?");
      await app.until(async () => (await administrators()).includes(NAME) === wanted, `Administrator is not ${wanted}`, 60_000);
      const label = wanted ? "Make standard user" : "Make administrator";
      await app.until(() => shown(`return document.querySelector(${JSON.stringify(`${card} .btn-user-privilege`)})?.textContent.includes(${JSON.stringify(label)});`), "The page shows the old rights");
    }
  });
  await app.test("Before an account is deleted the page knows what stays", { job: "users-before-removal", way: "assistant" }, async () => {
    const notes = await app.rpc("SystemRpc.userRemovalNotes", { username: NAME });
    assert.equal(typeof notes, "object");
    assert.ok(await account(), "Asking deleted it");
  });
  await app.test("A person limits the size of its home folder, and takes the limit away", { job: "users-home-limit", way: "person" }, async () => {
    const limit = async () => (await homed())?.diskSize ?? null;
    await openCard();
    if (await shown(`const set = document.querySelector(${JSON.stringify(`${card} .btn-home-limit-set`)}); return !set || set.disabled;`)) app.notHere("Homes on this computer can't have a limit");
    // The inside of this window is closed to a script, so it is judged from outside: the search field, the window, the limit.
    const WINDOW = "[data-recovery-key-entry]", there = () => shown(`return Boolean(document.querySelector("${WINDOW}"));`);
    const searched = async () => (await app.assistant("app.state.read", { id: "settings.state" })).value.searchQuery;
    const press = async (...keys) => { app.used.real += 1; await app.hands.do(keys.flatMap((key) => [key.length === 1 ? { text: key } : { key }, { wait: 0.15 }])); };
    const opened = async () => { await click(`${card} .btn-home-limit-set`); await app.until(there, "The window did not open"); await new Promise((done) => setTimeout(done, 800)); };
    await opened();
    await press("a", "b", "7", "Backspace", "Tab", "Tab", "Tab", "x");
    assert.equal(await searched(), "", "What was typed is in the search field");
    assert.ok(await there(), "The window closed while typing");
    await press("Escape");
    await app.until(async () => !(await there()), "Escape did not close it");
    assert.equal(await limit(), null, "Escape saved something");
    await opened();
    // "2", once around with Tab, "2" again: 22 only if Tab came back to the field. Then cut, pasted and sent with the keyboard.
    await press("2", "Tab", "Tab", "Tab", "2", "Control+a", "Control+x", "Control+v", "Enter");
    assert.equal(await searched(), "", "What was typed is in the search field");
    await app.until(async () => (await limit()) >= 22e9 && (await limit()) < 24e9, "The limit was not kept", 60_000);
    await openCard();
    await click(`${card} .btn-home-limit-off`);
    await app.until(async () => !(await limit()), "The limit is still there", 60_000);
  });
  await app.test("Before an account is deleted the question says what stays", { job: "users-before-removal", way: "person" }, async () => {
    await openCard();
    await click(`${card} .btn-delete-user`);
    await answerQuestion(app, "Apps other people use stay installed.", ".oud-actions .oud-btn-secondary");
    assert.ok(await account(), "The account is gone");
  });
  await app.test("When each person signed in last, and whether homes are encrypted, can be asked", { job: ["users-sign-in-records", "users-encryption-state"], way: "assistant" }, async () => {
    const records = await app.rpc("OSConfigurationRpc.getLoginUserRecords");
    assert.ok(records.some((one) => (one.username || one.user || one.name) === NAME), "The new account is missing");
    assert.equal(typeof (await app.rpc("DiskProtectionRpc.getStatus")).encrypted, "boolean");
  });
  await app.test("Cancel deletes nothing", { job: "users-delete", way: "failure" }, async () => {
    await openCard();
    await click(`${card} .btn-delete-user`);
    await answerQuestion(app, `Delete ${NAME}?`, ".oud-actions .oud-btn-secondary");
    await new Promise((done) => setTimeout(done, 2000));
    assert.ok(await account(), "The account is gone");
  });
  await app.test("Without an administrator no account is made, changed or deleted", { job: ["users-add", "users-edit-profile", "users-make-administrator", "users-delete"], way: "failure" }, async () => {
    const now = [await people(), await administrators()];
    for (const [method, input] of [["createUser", { username: `${NAME}b`, password }], ["updateUserProfile", { username: NAME, realName: "No" }], ["updateUserPrivileges", { username: NAME, isAdmin: true }], ["deleteUser", { username: NAME }]])
      await assert.rejects(app.rpc(`SystemRpc.${method}`, input), undefined, `${method} needs no administrator`);
    assert.deepEqual([await people(), await administrators()], now);
  });

  // ---- Printers ----
  const spool = path.join(await app.scratch(), "printed"), address = `ipp://localhost:${PORT}/ipp/print`;
  await mkdir(spool); await chmod(spool, 0o700);
  const queue = async () => (await printers()).split("\n").find((line) => line.includes(` ${NAME}:`));
  const add = async (uri) => {
    await app.person([{ action: "type", selector: '[data-add-printer] [name="name"]', value: NAME }, { action: "type", selector: '[data-add-printer] [name="uri"]', value: uri }]);
    await click('[data-add-printer] [type="submit"]');
  };
  await app.test("A printer that doesn't answer is not added, and the page says so", { job: "printers-add", way: "failure" }, async () => {
    assert.equal(await page("printers"), "ready");
    await add("ipp://localhost:9/ipp/print");
    await answerQuestion(app, "The printer was not added.", undefined, 120_000);
    assert.equal(await queue(), undefined);
  });
  await app.test("A person adds a printer", { job: "printers-add", way: "person" }, async () => {
    device = spawn("ippeveprinter", ["-k", "-d", spool, "-n", "localhost", "-p", String(PORT), "-r", "off", NAME], { stdio: "ignore" });
    await app.until(() => said("ipptool", "-t", address, "get-printer-attributes.test"), "The made-up printer didn't start");
    await add(address);
    await app.until(queue, "The printer was not added", 90_000);
    await app.until(() => shown(`return Boolean(document.querySelector('[data-remove-printer="${NAME}"]'));`), "The list doesn't show it");
  });
  await app.test("A person makes it their own default printer", { job: "printers-default", way: "person" }, async () => {
    await click(`[data-default-printer="${NAME}"]`);
    await app.until(async () => new RegExp(`^Default ${NAME}\\b`, "mu").test(await readFile(path.join(choices, "lpoptions"), "utf8").catch(() => "")), "The choice was not kept");
  });
  await app.test("A test page is printed", { job: "printers-test-page", way: "person" }, async () => {
    await click(`[data-test-printer="${NAME}"]`);
    await app.until(async () => (await readdir(spool, { recursive: true, withFileTypes: true })).some((entry) => entry.isFile()), "Nothing came out", 60_000);
  });
  await app.test("Without an administrator no printer is added or removed", { job: ["printers-add", "printers-remove"], way: "failure" }, async () => {
    const now = await printers();
    await assert.rejects(app.rpc("SystemRpc.addPrinter", { name: `${NAME}b`, uri: address }));
    await assert.rejects(app.rpc("SystemRpc.removePrinter", { name: NAME }));
    assert.equal(await printers(), now);
  });

  // ---- Updates: only looked at ----
  await app.test("A person sees the state of updates and their choices", { job: ["updates-prefer-check", "updates-prefer-notify", "updates-prefer-download"], way: "person" }, async () => {
    await page("updates");
    const state = (await app.rpc("UpdateRpc.getStatus")).state;
    const [rows, boxes] = await shown('return [[...document.querySelectorAll(\'[data-testid^="updates-"]\')].filter((r) => r.getClientRects().length).map((r) => r.textContent.trim()), document.querySelectorAll("[data-pref]").length];');
    assert.ok(rows.some(Boolean) || boxes, "The page is empty");
    assert.deepEqual([(await app.rpc("UpdateRpc.getStatus")).state, JSON.stringify(await app.rpc("UpdateRpc.getPreferences"))], [state, before.updates], "Looking changed something");
  });
  app.notRun("Download, install and restart", { job: ["updates-download", "updates-restart", "updates-cancel"], way: "person" }, "It would change the system; the release's own update test does it");

  // ---- Closed and opened again: one more password ----
  await app.test("After closing Settings it is locked again, and everything is as chosen", { job: ["login-screen-wallpaper", "login-screen-lock-actions", "users-add", "users-edit-profile", "users-make-administrator", "users-list", "printers-add", "printers-default"], way: "reopen" }, async () => {
    const chosen = (await greeter()).lockScreenActions !== false;
    await app.close();
    await app.openFromLauncher();
    await unlock("greeter");
    assert.equal(await shown('return document.querySelector("#greeter-lock-actions-toggle").checked;'), chosen);
    assert.equal(await shown(`return document.querySelector('#bg-panel-color-login .preset-color.selected')?.dataset.val;`), colour);
    await page("users");
    assert.equal(await shown(`return document.querySelector(${JSON.stringify(`${card} .edit-realname`)})?.value;`), "Live check two");
    await page("printers");
    assert.equal(await shown(`return Boolean(document.querySelector('[data-remove-printer="${NAME}"]'));`), true);
  });
  await app.test("A person removes the printer", { job: "printers-remove", way: "person" }, async () => {
    assert.ok((await queue())?.includes(`localhost:${PORT}`), "This is not the printer the script made");
    await click(`[data-remove-printer="${NAME}"]`);
    await answerQuestion(app, `Remove ${NAME}?`);
    await app.until(async () => !(await queue()), "The printer is still there", 60_000);
  });
  await app.test("A person deletes the account; its data is kept and the page says so", { job: "users-delete", way: "person" }, async () => {
    await page("users");
    await openCard();
    await click(`${card} .btn-delete-user`);
    assert.ok(await stillMine(), "This is not the account the script made");
    await answerQuestion(app, `Delete ${NAME}?`);
    await app.until(async () => !(await account()), "The account is still there", 120_000);
    await reads("Their data is kept");
    assert.ok(!await shown(`return Boolean(document.querySelector(${JSON.stringify(card)}));`), "The list still shows it");
  });
} finally { await app.finish(); }
