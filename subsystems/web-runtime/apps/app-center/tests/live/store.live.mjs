// App Center's store jobs from end to end: publishing one's own creation, its review, and what a customer does with it.
// Everything runs against a portal made for tests, on the machine itself; without one nothing is tried ("not run").
// APPMAGE_LIVE_STORE names its private folder. portal.json there holds { url, accounts: [publisher, customer] with email
// and password, decisions }: a socket that takes { decision: approve | reject | request-changes | pull, appId, reason }.
// The computer is pointed at that portal the way any computer is (Root1's portal address) and back again at the end.
// Two small apps are made, published, installed and removed: one by clicks and typing, one the Assistant's way.
// Left behind: the two test accounts' publisher keys, revoked, in the Wallet of the account under test.
// Run: APPMAGE_LIVE_STORE=<folder> just test-app-script <instance> <uid> app-center/tests/live/store.live.mjs
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import http from "node:http";
import { chown, lstat, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { LiveApp, osCfg } from "./live-app.mjs";

const run = promisify(execFile);
const uid = process.argv[2];
const app = new LiveApp({ uid, appId: "org.appmage.AppCenter", name: "App Center" });
const slowCli = osCfg(uid, (program, args) => run(program, [...args, "--timeout", "900000"], { timeout: 920_000, maxBuffer: 16 * 1024 * 1024 }));
const JOBS = ["read-store-account", "sign-out-of-store", "list-creations", "review-before-publishing", "change-creation-id", "take-listing-screenshots", "add-listing-screenshot",
  "remove-listing-screenshot", "install-creation", "set-up-publisher-key", "publish-creation", "update-store-listing", "withdraw-submission", "appeal-decision", "read-submission", "fix-rejected-creation",
  "delete-creation-project", "list-publisher-keys", "revoke-publisher-key", "read-reviews-of-own-apps", "reply-to-review", "read-store-details", "update-store-app", "rate-store-app", "report-to-store"];
const LONG = 10 * 60_000;

/** An answer of the store's services as it is, also a refusal: { ok, code, error, … }. */
const ask = (method, params = {}) => slowCli(["rpc", "call", method, "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url")])
  .catch((error) => ({ ok: false, code: error.code, error: error.message }));
const does = async (method, params) => { const answer = await ask(method, params); assert.notEqual(answer?.ok, false, `${method}: ${answer?.code || ""} ${answer?.error || ""}`); return answer; };
const refused = async (method, params, code) => { const answer = await ask(method, params); assert.equal(answer?.ok, false, `${method} was not refused`); if (code) assert.match(String(answer.code), code); return answer; };

const folder = process.env.APPMAGE_LIVE_STORE || "";
let store = null, missing = "This needs a portal made for tests on the machine: set APPMAGE_LIVE_STORE to its folder";
if (folder) {
  try {
    if ((await stat(folder)).mode & 0o077) throw new Error("its folder is open to other accounts");
    store = JSON.parse(await readFile(path.join(folder, "portal.json"), "utf8"));
    const { hostname, protocol } = new URL(store.url);
    if (protocol !== "http:" || hostname !== "127.0.0.1") throw new Error("only a portal on this machine is used");
    if (store.accounts?.length !== 2) throw new Error("two accounts are needed");
  } catch (error) { store = null; missing = `The test portal can't be used: ${error.message}`; }
}
const { home } = await app.rpc("FileManagerRpc.getUserDirectories");
const gid = (await stat(home)).gid;
const stateFolder = path.join(home, ".local/share/appmage/store");
/** The apps from a store that are listed as installed, by id. */
const storeApps = async () => (await jsonAt(path.join(stateFolder, "installs.json")))?.apps || {};
const jsonAt = (file) => readFile(file, "utf8").then(JSON.parse, (error) => { if (error.code === "ENOENT") return null; throw error; });
if (store) {
  const now = await ask("AppStoreRpc.status");
  if (now.signedIn) { store = null; missing = "The person is signed in to a store; their account is left alone"; }
  else if (Object.keys(await storeApps()).length) { store = null; missing = "Apps from a store are installed; they are left alone"; }
}
if (!store) {
  for (const job of JOBS) for (const way of ["person", "assistant", "failure", "reopen"]) app.notRun("The store's jobs", { job, way }, missing);
  await app.finish();
  process.exit();
}

const [publisher, customer] = store.accounts;
const decide = (body) => new Promise((resolve, reject) => {
  const request = http.request({ socketPath: store.decisions, method: "POST", path: "/" }, (response) => {
    let text = "";
    response.on("data", (part) => { text += part; }).on("end", () => { const answer = JSON.parse(text || "{}"); if (answer.error) reject(new Error(answer.error.message)); else resolve(answer); });
  });
  request.on("error", reject).end(JSON.stringify(body));
});

// ── what is put back ──
const portalAddress = async () => (await run("appmage-rootctl", ["system-portal-get"])).stdout.trim();
const addressBefore = await portalAddress();
const isAddress = (text) => { try { return JSON.parse(text); } catch { return text; } };
const override = (() => { const value = isAddress(addressBefore); return typeof value === "string" ? value : value?.isOverride ? value.url : ""; })(); // "" is the built-in address
const files = await Promise.all(["installs.json", "catalog-copy.json"].map(async (name) => [path.join(stateFolder, name), await readFile(path.join(stateFolder, name)).catch((error) => { if (error.code === "ENOENT") return null; throw error; })]));
const mark = `livetest${process.pid}`;
const projects = new Map();   // key -> { project, id, folder }
const pictures = path.join(home, "Pictures", mark);
app.cleanup(async () => {
  const problems = [];
  const attempt = async (work) => { try { await work(); } catch (error) { problems.push(error.message); } };
  const installedNow = await ask("CreationRpc.list");
  for (const { id } of projects.values()) if (JSON.stringify(installedNow).includes(id)) await ask("CreationRpc.uninstallApp", { appId: id, keepData: false });
  const { creations = [] } = await ask("CreationRpc.list");
  for (const { project } of projects.values()) if (creations.some((item) => item.project === project && item.projectHere !== false)) await attempt(() => does("CreationRpc.deleteProject", { project, keepInstalled: false }));
  await ask("AppStoreRpc.signOut");
  for (const [file, was] of files) await attempt(async () => { if (was === null) return rm(file, { force: true }); await writeFile(file, was); return chown(file, Number(uid), gid); });
  await attempt(() => rm(pictures, { recursive: true, force: true }));
  await attempt(async () => { await run("appmage-rootctl", ["system-portal-set", override]); assert.equal(await portalAddress(), addressBefore, "the portal's address is not the one from before"); });
  if (problems.length) throw new Error(problems.join("; "));
});

// ── the window ──
const VIEW = '[data-command="appcenter.view.set"][data-value="creations"]';
const card = (key) => `.ac-creation-card[data-project=${JSON.stringify(projects.get(key).project)}]`;
const SHEET = ".ac-creations-sheet";
const click = (selector, timeout = 30_000) => app.person([{ action: "wait", selector, state: "visible", timeout }, { action: "click", selector }]);
const answer = (action) => app.overlay([{ action: "wait", selector: `.oud-actions [data-action="${action}"]`, state: "visible" }, { action: "click", selector: `.oud-actions [data-action="${action}"]` }]);
const textOf = async (selector) => (await app.person([{ action: "wait", selector, state: "visible" }, { action: "text", selector }]))[1];
const shown = (selector, what, ms = 60_000) => app.until(async () => (await app.person([{ action: "count", selector }]))[0] > 0, what, ms);
const gone = (selector, what, ms = 60_000) => app.until(async () => (await app.person([{ action: "count", selector }]))[0] === 0, what, ms);
const showCreations = async () => {
  await app.assistant("appcenter.view.set", { view: "discover" });   // so that it reads them again
  await click(VIEW);
  await shown('[data-store-view="creations"]', "My creations did not open");
};
const inState = async (key, state) => { await showCreations(); await shown(`${card(key)}[data-state="${state}"]`, `The card does not say ${state}`); };
const act = async (key, action) => {
  const button = `${card(key)} [data-action="${action}"]`;
  if ((await app.person([{ action: "count", selector: `${card(key)} .ac-creation-actions [data-action="${action}"]` }]))[0] > 0) return click(button);
  await click(`${card(key)} .ac-creation-more`);
  return click(button);
};
const closeSheet = async () => { await click(`${SHEET} footer [data-flow="close"], ${SHEET} [data-sheet="close"]`); await gone(SHEET, "The dialog stays open"); };
const reviewSheet = async (key, action = "publish") => { await act(key, action); await shown(`${SHEET} [data-phase="review"], ${SHEET}[data-phase="review"]`, "The review before publishing did not open", LONG); };
const pictureCount = async () => (await app.person([{ action: "count", selector: `${SHEET} .ac-publish-shot` }]))[0];

const signIn = async ({ email, password }) => {
  await showCreations();
  await click('[data-account="email"]');
  await app.person([
    { action: "wait", selector: ".ac-store-signin [name=email]", state: "visible" }, { action: "type", selector: ".ac-store-signin [name=email]", value: email },
    { action: "type", selector: ".ac-store-signin [name=password]", value: password }, { action: "click", selector: ".ac-store-signin button[type=submit]" },
  ]);
  await shown('.ac-creations-account [data-account="signout"]', "The sign-in did not work");
  assert.equal((await does("AppStoreRpc.status")).email, email);
};
const signOut = async () => { await does("AppStoreRpc.signOut"); await showCreations(); };

// ── the creations ──
const mine = async (key) => (await does("AppStoreRpc.creations")).creations.find((item) => item.project === projects.get(key).project);
const submissionOf = async (key) => (await mine(key))?.store?.submissionId;
const installedApp = async (key) => ((await ask("CreationRpc.list")).creations || []).some((item) => item.id === projects.get(key).id && item.installed);
const fromStore = async (key) => (await storeApps())[projects.get(key).id] || null;
const make = async (key, name) => {
  const id = `local.${mark}.${name}`;
  const made = await does("CreationRpc.start", { kind: "app", id, name: `Live test ${name}`, request: "A small list of glasses of water, made by a test", appType: "full",
    description: "Counts glasses of water. Made by an automatic test of App Center and removed again.",
    commands: [{ id: "glass.add", title: "Add a glass", description: "Add one glass of water", risk: "local-write", input: { type: "object", properties: { text: { type: "string", maxLength: 80 } } } }] });
  projects.set(key, { project: made.project, id, folder: made.folder });
  // An id only the system may use: the store refuses it, and the person has to choose another one.
  for (const file of ["creation.json", "app.json"]) await edit(key, file, (content) => ({ ...content, id: `org.appmage.${mark}${name}` }));
};
const edit = async (key, name, change) => {
  const file = path.join(projects.get(key).folder, name);
  assert.ok((await lstat(file)).isFile());
  await writeFile(file, `${JSON.stringify(change(JSON.parse(await readFile(file, "utf8"))), null, 2)}\n`);
};
const idOnDisk = async (key) => JSON.parse(await readFile(path.join(projects.get(key).folder, "app.json"), "utf8")).id;

const chosen = { A: `local.${mark}.First`, B: `local.${mark}.Second` };
const NOWHERE = "no-such-project", NO_SUBMISSION = "sub_00000000000000000000";
const P = (key) => ({ project: projects.get(key).project });

try {
  await app.test("The store's address is the test portal's", { job: "read-store-account", way: "failure" }, async () => {
    await run("appmage-rootctl", ["system-portal-set", store.url]);
    await app.until(async () => (await ask("AppStoreRpc.status")).portalUrl === store.url, "The computer still uses another store");
    assert.equal((await ask("AppStoreRpc.status")).signedIn, false);
    await refused("AppStoreRpc.signIn", { email: publisher.email, password: "not the password" });
    assert.equal((await ask("AppStoreRpc.status")).signedIn, false, "a wrong password signs nobody in");
  });
  // Whatever goes wrong above: nothing below may ever reach another store.
  if ((await ask("AppStoreRpc.status")).portalUrl !== store.url) throw new Error("This computer does not use the test portal; nothing was published");
  await make("A", "One");
  await make("B", "Two");

  await app.test("My creations lists both, not published yet", { job: "list-creations", way: "person" }, async () => {
    await app.openFromLauncher();
    await showCreations();
    for (const key of ["A", "B"]) assert.match(await textOf(card(key)), /Live test/u);
  });
  await app.test("The Assistant lists them", { job: "list-creations", way: "assistant" }, async () => {
    for (const key of ["A", "B"]) assert.equal((await mine(key)).store.state, "draft");
  });
  await app.test("Signed out: sent is nothing, and the card offers to sign in", { job: ["publish-creation", "list-creations", "sign-out-of-store"], way: "failure" }, async () => {
    await refused("AppStoreRpc.publish", P("A"), /STORE_SIGN_IN_REQUIRED/u);
    await shown(`${card("A")} [data-action="sign-in"]`, "The card does not offer to sign in");
    const none = await ask("AppStoreRpc.signOut");
    assert.equal(none.signedIn, false, "signing out twice does no harm");
  });
  await app.test("Signing in with email and password shows the account", { job: "read-store-account", way: "person" }, async () => {
    await signIn(publisher);
    assert.ok((await textOf(".ac-creations-account")).includes(publisher.email));
  });
  await app.test("The Assistant reads who is signed in", { job: "read-store-account", way: "assistant" }, async () => {
    const now = await does("AppStoreRpc.status");
    assert.deepEqual([now.signedIn, now.email, now.uploadKeyRegistered], [true, publisher.email, false]);
  });

  // ── before publishing ──
  await app.test("The review before publishing says what the store would refuse", { job: "review-before-publishing", way: "person" }, async () => {
    await showCreations();
    await reviewSheet("A");
    await shown(`${SHEET} .ac-publish-blocker [name=newId]`, "The reserved id is not refused");
    const [disabled] = await app.person([{ action: "eval", code: `return document.querySelector('${SHEET} [data-flow="send"]').disabled;` }]);
    assert.equal(disabled, true);
  });
  await app.test("The Assistant reads the same review", { job: "review-before-publishing", way: "assistant" }, async () => {
    const review = await does("AppStoreRpc.prepare", P("B"));
    assert.ok(review.blockers.some((item) => item.fix === "change-id"));
    assert.ok(review.suggestedId);
  });
  await app.test("A project that isn't there has no review, no pictures and nothing to publish", { job: ["review-before-publishing", "take-listing-screenshots", "install-creation"], way: "failure" }, async () => {
    for (const method of ["AppStoreRpc.prepare", "AppStoreRpc.captureScreenshots", "CreationRpc.deploy", "AppStoreRpc.publish"]) await refused(method, { project: NOWHERE });
  });
  await app.test("An id that no app can have is refused", { job: "change-creation-id", way: "failure" }, async () => {
    const was = await idOnDisk("B");
    await refused("AppStoreRpc.changeId", { ...P("B"), id: "org.appmage.Mine" }, /SYSTEM_ID/u);
    await refused("AppStoreRpc.changeId", { ...P("B"), id: "not an id" }, /INVALID_ID/u);
    assert.equal(await idOnDisk("B"), was);
  });
  await app.test("A new id typed in the dialog", { job: "change-creation-id", way: "person" }, async () => {
    await app.person([{ action: "clear", selector: `${SHEET} [name=newId]` }, { action: "type", selector: `${SHEET} [name=newId]`, value: chosen.A }, { action: "click", selector: `${SHEET} [data-flow="change-id"]` }]);
    await gone(`${SHEET} [name=newId]`, "The id is still refused");
    assert.equal(await idOnDisk("A"), chosen.A);
    projects.get("A").id = chosen.A;
  });
  await app.test("The Assistant changes an id", { job: "change-creation-id", way: "assistant" }, async () => {
    await does("AppStoreRpc.changeId", { ...P("B"), id: chosen.B });
    assert.equal(await idOnDisk("B"), chosen.B);
    projects.get("B").id = chosen.B;
  });
  await app.test("Install it here from the review", { job: "install-creation", way: "person" }, async () => {
    await click(`${SHEET} [data-flow="install"]`);
    await shown(`${SHEET} [data-flow="take-shots"]`, "It was not installed", LONG);
    assert.ok(await installedApp("A"));
  });
  await app.test("The Assistant installs a creation", { job: "install-creation", way: "assistant" }, async () => {
    await does("CreationRpc.deploy", P("B"));
    assert.ok(await installedApp("B"));
  });
  await app.test("Take a picture of it", { job: "take-listing-screenshots", way: "person" }, async () => {
    await click(`${SHEET} [data-flow="take-shots"]`);
    await app.until(async () => (await pictureCount()) === 1, "No picture was taken", 180_000);
  });
  await app.test("The Assistant takes one", { job: "take-listing-screenshots", way: "assistant" }, async () => {
    const { saved } = await does("AppStoreRpc.captureScreenshots", { ...P("B"), count: 1 });
    assert.equal(saved.length, 1);
  });
  // A picture of its own to add: the one just taken, as a file in Pictures.
  const picture = path.join(pictures, "water.png");
  await app.test("Add a picture from a folder", { job: "add-listing-screenshot", way: "person" }, async () => {
    await mkdir(pictures, { recursive: true, mode: 0o700 });
    const [source] = await app.person([{ action: "eval", code: `return document.querySelector('${SHEET} .ac-publish-shot img').src;` }]);
    const [, kind, data] = /^data:image\/(png|jpeg);base64,(.+)$/u.exec(source) || [];
    assert.ok(data, "the review shows the picture itself");
    const own = kind === "png" ? picture : picture.replace(/png$/u, "jpg");
    await writeFile(own, Buffer.from(data, "base64"));
    for (const file of [pictures, own]) await chown(file, Number(uid), gid);
    await click(`${SHEET} [data-flow="add-shot"]`);
    const open = async (name) => {
      const [found] = await app.until(() => app.overlay([{ action: "eval", code: `const row = [...document.querySelectorAll(".ofm-browser-item")].find((one) => one.querySelector(".ofm-item-name")?.textContent === ${JSON.stringify(name)}); if (!row) return null; row.click(); row.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); return true;` }]).then((value) => (value[0] ? value : null)), `${name} is not in the picker`);
      assert.ok(found);
    };
    await open(mark);
    await open(path.basename(own));
    await app.until(async () => (await pictureCount()) === 2, "The picture was not added");
    projects.get("A").picture = own;
  });
  await app.test("The Assistant adds a picture", { job: "add-listing-screenshot", way: "assistant" }, async () => {
    assert.equal((await does("AppStoreRpc.addScreenshot", { ...P("B"), file: projects.get("A").picture })).total, 2);
  });
  await app.test("A text file is no picture, and a picture that isn't there is not removed", { job: ["add-listing-screenshot", "remove-listing-screenshot"], way: "failure" }, async () => {
    const text = path.join(pictures, "text.png");
    await writeFile(text, "words");
    await chown(text, Number(uid), gid);
    await refused("AppStoreRpc.addScreenshot", { ...P("B"), file: text });
    await refused("AppStoreRpc.removeScreenshot", { ...P("B"), index: 5 }, /NOT_FOUND/u);
    assert.equal((await does("AppStoreRpc.prepare", P("B"))).screenshots.count, 2);
  });
  await app.test("Remove a picture", { job: "remove-listing-screenshot", way: "person" }, async () => {
    await click(`${SHEET} [data-flow="remove-shot"][data-index="2"]`);
    await app.until(async () => (await pictureCount()) === 1, "The picture is still there");
  });
  await app.test("The Assistant removes one", { job: "remove-listing-screenshot", way: "assistant" }, async () => {
    assert.equal((await does("AppStoreRpc.removeScreenshot", { ...P("B"), index: 2 })).total, 1);
  });

  // ── publishing ──
  await app.test("Without a registered key there is none to revoke", { job: ["set-up-publisher-key", "list-publisher-keys", "revoke-publisher-key"], way: "failure" }, async () => {
    assert.deepEqual((await does("AppStoreRpc.publisherKeys")).keys.filter((key) => key.current), []);
    await refused("AppStoreRpc.revokePublisherKey", { keyId: "0".repeat(32) });
  });
  await app.test("Send it to the store; the first time this makes the publisher key", { job: ["publish-creation", "set-up-publisher-key"], way: "person" }, async () => {
    await click(`${SHEET} [data-flow="send"]`);
    await shown(`${SHEET} .ac-publish-result`, "Nothing came back from the store", LONG);
    assert.equal((await app.person([{ action: "count", selector: `${SHEET} [data-publish-failure]` }]))[0], 0, await textOf(`${SHEET} .ac-publish-body`));
    await closeSheet();
    assert.ok(await submissionOf("A"));
    assert.equal((await does("AppStoreRpc.status")).uploadKeyRegistered, true);
  });
  let firstKey;
  await app.test("My creations lists the key of this account", { job: "list-publisher-keys", way: "person" }, async () => {
    await showCreations();
    firstKey = (await does("AppStoreRpc.publisherKeys")).keys.find((key) => key.current).keyId;
    await shown(`.ac-key-row[data-key-id="${firstKey}"] [data-key-revoke]`, "The key is not listed");
  });
  await app.test("Revoke it", { job: "revoke-publisher-key", way: "person" }, async () => {
    await click(`[data-key-revoke="${firstKey}"]`);
    await answer("confirm");
    await gone(`[data-key-revoke="${firstKey}"]`, "The key can still be revoked");
    assert.equal((await does("AppStoreRpc.publisherKeys")).keys.find((key) => key.keyId === firstKey).status, "revoked");
  });
  let secondKey;
  await app.test("The Assistant sets up a new key and lists it", { job: ["set-up-publisher-key", "list-publisher-keys"], way: "assistant" }, async () => {
    await does("AppStoreRpc.registerKey", {});
    secondKey = (await does("AppStoreRpc.publisherKeys")).keys.find((key) => key.current)?.keyId;
    assert.ok(secondKey && secondKey !== firstKey);
  });
  await app.test("The Assistant publishes", { job: "publish-creation", way: "assistant" }, async () => {
    const { submission } = await does("AppStoreRpc.publish", P("B"));
    assert.ok(submission.submissionId);
    await refused("AppStoreRpc.publish", P("B"), /ALREADY_WAITING/u);
  });

  // ── the store decides ──
  await app.test("Where it is in the store", { job: "read-submission", way: "person" }, async () => {
    await showCreations();
    await act("A", "view-status");
    await shown(`${SHEET} .ac-creation-history li`, "The dialog has no history");
    await closeSheet();
  });
  await app.test("The Assistant reads a submission", { job: "read-submission", way: "assistant" }, async () => {
    const id = await submissionOf("B");
    assert.equal((await does("AppStoreRpc.submission", { submissionId: id })).submission.submissionId, id);
  });
  await app.test("A submission that isn't there: nothing to read, withdraw, appeal or fix", { job: ["read-submission", "withdraw-submission", "appeal-decision", "fix-rejected-creation"], way: "failure" }, async () => {
    for (const method of ["submission", "withdraw", "fixRequest"]) await refused(`AppStoreRpc.${method}`, { submissionId: NO_SUBMISSION });
    await refused("AppStoreRpc.appeal", { submissionId: NO_SUBMISSION, message: "Please look at it again." });
    await refused("AppStoreRpc.appeal", { submissionId: await submissionOf("B"), message: "Please look at it again." });   // nothing was decided yet
    await refused("AppStoreRpc.fixRequest", { submissionId: await submissionOf("B") }, /NOTHING_TO_FIX/u);
  });
  await app.test("Withdraw it", { job: "withdraw-submission", way: "person" }, async () => {
    await showCreations();
    await act("A", "withdraw");
    await answer("confirm");
    await shown(`${card("A")}[data-state="withdrawn"]`, "It was not withdrawn");
  });
  await app.test("The Assistant withdraws one", { job: "withdraw-submission", way: "assistant" }, async () => {
    await does("AppStoreRpc.withdraw", { submissionId: await submissionOf("B") });
    assert.equal((await mine("B")).store.state, "withdrawn");
  });
  await app.test("Sent again and not accepted: the reason is shown, with a way to fix it", { job: "fix-rejected-creation", way: "person" }, async () => {
    for (const key of ["A", "B"]) {
      await does("AppStoreRpc.publish", P(key));
      await decide({ decision: "reject", appId: chosen[key], reason: "The picture shows nothing" });
    }
    await inState("A", "rejected");
    await act("A", "fix-issues");
    assert.match(await textOf(`${SHEET} .ac-publish-body`), /The picture shows nothing/u);
    await shown(`${SHEET} [data-sheet="fix-with-assistant"]`, "The Assistant is not offered");
    await closeSheet();
  });
  await app.test("The Assistant gets what has to be fixed", { job: "fix-rejected-creation", way: "assistant" }, async () => {
    assert.match((await does("AppStoreRpc.fixRequest", { submissionId: await submissionOf("B") })).request, /The picture shows nothing/u);
  });
  await app.test("Appeal the decision", { job: "appeal-decision", way: "person" }, async () => {
    await act("A", "appeal");
    await app.overlay([{ action: "wait", selector: ".oud-input", state: "visible" }, { action: "type", selector: ".oud-input", value: "The picture shows its list of glasses." }]);
    await answer("confirm");
    await app.until(async () => JSON.stringify((await does("AppStoreRpc.submission", { submissionId: await submissionOf("A") })).submission).includes("appeal"), "The appeal did not arrive");
  });
  await app.test("The Assistant appeals; a second time is refused", { job: "appeal-decision", way: "assistant" }, async () => {
    const submissionId = await submissionOf("B"), message = "The picture shows its list of glasses.";
    await does("AppStoreRpc.appeal", { submissionId, message });
    await refused("AppStoreRpc.appeal", { submissionId, message });
  });
  for (const key of ["A", "B"]) await decide({ decision: "approve", appId: chosen[key] });

  // ── its page in the store ──
  const listing = async (key) => { await ask("AppStoreRpc.updates"); return (await does("AppStoreRpc.details", { appId: chosen[key] })).app; };
  await app.test("Change the text in the store", { job: "update-store-listing", way: "person" }, async () => {
    await inState("A", "published");
    await reviewSheet("A", "update-listing");
    const description = "Counts glasses of water, with a new sentence.";
    await app.person([{ action: "clear", selector: `${SHEET} [name=description]` }, { action: "type", selector: `${SHEET} [name=description]`, value: description }, { action: "click", selector: `${SHEET} [data-flow="send"]` }]);
    await shown(`${SHEET} .ac-publish-result[data-tone="success"]`, "The listing was not changed", 120_000);
    await closeSheet();
    await app.until(async () => JSON.stringify(await listing("A")).includes(description), "The store shows the old text");
  });
  await app.test("The Assistant changes one", { job: "update-store-listing", way: "assistant" }, async () => {
    const description = "Counts glasses of water, changed by the Assistant.";
    await does("AppStoreRpc.updateListing", { ...P("B"), description });
    await app.until(async () => JSON.stringify(await listing("B")).includes(description), "The store shows the old text");
  });
  await app.test("Sign out of the store", { job: "sign-out-of-store", way: "person" }, async () => {
    await showCreations();
    await click('.ac-creations-account [data-account="signout"]');
    await shown('.ac-creations-account[data-signed-in="false"]', "Still signed in");
    assert.equal((await ask("AppStoreRpc.status")).signedIn, false);
  });
  for (const key of ["A", "B"]) await does("CreationRpc.uninstallApp", { appId: chosen[key], keepData: false });

  // ── as a customer ──
  await signIn(customer);
  await app.test("What only the publisher may do, another account can't", { job: ["update-store-listing", "reply-to-review"], way: "failure" }, async () => {
    await refused("AppStoreRpc.updateListing", { ...P("A"), description: "Changed by somebody else, which must not happen." });
    await refused("AppStoreRpc.reply", { reviewId: "no-such-review", text: "Thank you" });
    assert.ok(!JSON.stringify(await listing("A")).includes("somebody else"));
  });
  const details = async (key) => {
    await app.assistant("appcenter.view.set", { view: "discover" });
    await app.assistant("appcenter.details.open", { provider: "store", id: chosen[key] });
    await shown(`.ac-store-details[data-app="${chosen[key]}"]`, "The store's details did not open");
  };
  const closeDetails = () => app.assistant("appcenter.details.close");
  await app.test("The page of an app in the store", { job: "read-store-details", way: "person" }, async () => {
    await app.assistant("appcenter.view.set", { view: "discover" });
    await details("A");
    assert.match(await textOf(".ac-store-details"), /Works like a built-in app|%/u);
    await closeDetails();
  });
  await app.test("The Assistant reads it", { job: "read-store-details", way: "assistant" }, async () => {
    assert.equal((await listing("B")).id, chosen.B);
  });
  await app.test("An app that isn't in the store has no page, update or rating", { job: ["read-store-details", "update-store-app", "rate-store-app", "report-to-store"], way: "failure" }, async () => {
    const appId = `local.${mark}.Nothing`;
    await refused("AppStoreRpc.details", { appId });
    await refused("AppStoreRpc.update", { appId });
    await refused("AppStoreRpc.review", { appId, rating: 5 });
    await refused("AppStoreRpc.report", { kind: "app", targetId: appId, reason: "There is no such app" });
  });
  for (const key of ["A", "B"]) { await does("AppStoreRpc.install", { appId: chosen[key] }); assert.ok(await fromStore(key), "The app from the store is not recorded as installed"); }
  await app.test("Rate it", { job: "rate-store-app", way: "person" }, async () => {
    await details("A");
    await app.person([{ action: "check", selector: '.ac-store-review-form [name="rating"][value="4"]' }, { action: "type", selector: ".ac-store-review-form [name=text]", value: "Counts well" }, { action: "click", selector: ".ac-store-review-form button[type=submit]" }]);
    await app.until(async () => JSON.stringify((await does("AppStoreRpc.details", { appId: chosen.A })).reviews).includes("Counts well"), "The review is not in the store");
  });
  await app.test("Report it", { job: "report-to-store", way: "person" }, async () => {
    await click('.ac-store-report[data-kind="app"]');
    await app.person([{ action: "type", selector: ".ac-store-report-form [name=reason]", value: "Reported by a test" }, { action: "click", selector: ".ac-store-report-form button[type=submit]" }]);
    await gone(".ac-store-report-form", "The report was not taken");
    await closeDetails();
  });
  await app.test("The Assistant rates one and reports one", { job: ["rate-store-app", "report-to-store"], way: "assistant" }, async () => {
    await does("AppStoreRpc.review", { appId: chosen.B, rating: 5, text: "Very good" });
    await does("AppStoreRpc.report", { kind: "app", targetId: chosen.B, reason: "Reported by a test" });
  });

  // ── the publisher answers and sends an update that asks for more ──
  await signOut();
  await signIn(publisher);
  const reviews = async () => (await does("AppStoreRpc.myReviews", {})).reviews;
  await app.test("Reviews of my apps", { job: "read-reviews-of-own-apps", way: "person" }, async () => {
    await shown(".ac-store-review .ac-store-reply", "The reviews are not shown");
    assert.match(await textOf('[aria-labelledby="ac-cg-reviews"]'), /Counts well/u);
  });
  await app.test("The Assistant reads them", { job: "read-reviews-of-own-apps", way: "assistant" }, async () => {
    assert.deepEqual((await reviews()).map((item) => item.appId).sort(), [chosen.A, chosen.B].sort());
  });
  await app.test("Reply to one", { job: "reply-to-review", way: "person" }, async () => {
    const { reviewId } = (await reviews()).find((item) => item.appId === chosen.A);
    const form = `[data-review=${JSON.stringify(reviewId)}] .ac-store-reply`;
    await app.person([{ action: "type", selector: `${form} textarea`, value: "Thank you for counting" }, { action: "click", selector: `${form} button` }]);
    await app.until(async () => JSON.stringify(await reviews()).includes("Thank you for counting"), "The reply is not in the store");
  });
  await app.test("The Assistant replies", { job: "reply-to-review", way: "assistant" }, async () => {
    await does("AppStoreRpc.reply", { reviewId: (await reviews()).find((item) => item.appId === chosen.B).reviewId, text: "Glad you like it" });
    assert.match(JSON.stringify(await reviews()), /Glad you like it/u);
  });
  const MORE = "clipboard.read";
  for (const key of ["A", "B"]) {
    await edit(key, "app.json", (manifest) => ({ ...manifest, permissions: [...new Set([...(manifest.permissions || []), MORE])] }));
    await does("AppStoreRpc.publish", P(key));
    await decide({ decision: "approve", appId: chosen[key] });
  }
  await signOut();
  await signIn(customer);
  await app.test("An update that asks for more shows it first, and is installed after a yes", { job: "update-store-app", way: "person" }, async () => {
    const before = await fromStore("A");
    await ask("AppStoreRpc.updates");
    const { app: offered } = await does("AppStoreRpc.details", { appId: chosen.A });
    assert.ok(offered.updateAvailable, `No update is offered: ${offered.installedVersion} is installed, ${offered.latest?.version} is in the store`);
    await details("A");
    await click(".ac-store-update-btn");
    await shown(`.ac-store-update-ask [data-permission="${MORE}"]`, "What it asks for is not shown", 120_000);
    assert.equal((await fromStore("A")).version, before.version, "nothing changes before the yes");
    await click(".ac-store-accept");
    await app.until(async () => (await fromStore("A")).version !== before.version, "The update was not installed", 120_000);
  });
  await app.test("The Assistant can't install it without that yes, and can with it", { job: "update-store-app", way: "assistant" }, async () => {
    const before = await fromStore("B");
    const { added } = await refused("AppStoreRpc.update", { appId: chosen.B }, /PERMISSIONS_ADDED/u);
    if (added) assert.deepEqual(added, [MORE]);
    await refused("AppStoreRpc.update", { appId: chosen.B, acceptPermissions: ["location"] }, /PERMISSIONS_ADDED/u);
    assert.equal((await fromStore("B")).version, before.version);
    await does("AppStoreRpc.update", { appId: chosen.B, acceptPermissions: [MORE] });
    assert.notEqual((await fromStore("B")).version, before.version);
  });
  await app.test("The Assistant signs out", { job: "sign-out-of-store", way: "assistant" }, async () => {
    await does("AppStoreRpc.signOut");
    assert.equal((await ask("AppStoreRpc.status")).signedIn, false);
  });

  // ── everything again after closing the window ──
  await signIn(publisher);
  await app.test("The Assistant revokes a key", { job: "revoke-publisher-key", way: "assistant" }, async () => {
    await does("AppStoreRpc.revokePublisherKey", { keyId: secondKey });
    assert.equal((await does("AppStoreRpc.publisherKeys")).keys.find((key) => key.keyId === secondKey).status, "revoked");
  });
  const KEPT = JOBS.filter((job) => !["delete-creation-project", "remove-listing-screenshot", "sign-out-of-store"].includes(job));
  await app.test("After closing and opening again all of it is still so", { job: KEPT, way: "reopen" }, async () => {
    await app.close();
    await app.openFromLauncher();
    await inState("A", "published");
    assert.ok((await textOf(".ac-creations-account")).includes(publisher.email));
    assert.match(await textOf('[aria-labelledby="ac-cg-reviews"]'), /Counts well/u);
    for (const id of [firstKey, secondKey]) assert.equal((await app.person([{ action: "count", selector: `[data-key-revoke="${id}"]` }]))[0], 0, "a revoked key stays revoked");
    for (const key of ["A", "B"]) {
      assert.equal(await idOnDisk(key), chosen[key]);
      assert.ok(await fromStore(key));
      const page = JSON.stringify(await does("AppStoreRpc.details", { appId: chosen[key] }));
      assert.match(page, key === "A" ? /with a new sentence[\s\S]*Thank you for counting/u : /changed by the Assistant[\s\S]*Glad you like it/u);
      assert.equal((await does("AppStoreRpc.submission", { submissionId: await submissionOf(key) })).submission.status, "published");
    }
  });
  await app.test("One picture is left, as before", { job: "remove-listing-screenshot", way: "reopen" }, async () => {
    for (const key of ["A", "B"]) assert.equal((await does("AppStoreRpc.prepare", P(key))).screenshots.count, 1);
  });

  // ── the end of the projects ──
  await app.test("A project is not deleted without a yes, nor quietly while its app is installed", { job: "delete-creation-project", way: "failure" }, async () => {
    await act("A", "delete-project");
    await answer("cancel");
    await refused("CreationRpc.deleteProject", { ...P("B"), keepInstalled: false });
    for (const key of ["A", "B"]) assert.ok((await stat(projects.get(key).folder)).isDirectory());
  });
  await app.test("Move a project to the Trash", { job: "delete-creation-project", way: "person" }, async () => {
    await act("A", "delete-project");
    await answer("confirm");
    await app.until(() => stat(projects.get("A").folder).then(() => false, (error) => error.code === "ENOENT"), "The project is still there");
  });
  await app.test("The Assistant moves one there; its app stays", { job: "delete-creation-project", way: "assistant" }, async () => {
    await does("CreationRpc.deleteProject", { ...P("B"), keepInstalled: true });
    await assert.rejects(stat(projects.get("B").folder), { code: "ENOENT" });
    assert.ok(await fromStore("B"));
  });
  await does("AppStoreRpc.signOut");
  await app.test("After closing and opening again the projects are gone and nobody is signed in", { job: ["delete-creation-project", "sign-out-of-store"], way: "reopen" }, async () => {
    await app.close();
    await app.openFromLauncher();
    await showCreations();
    await shown('.ac-creations-account[data-signed-in="false"]', "Somebody is signed in");
    // Their installed copies stay listed, without a project.
    const { creations } = await does("AppStoreRpc.creations");
    for (const key of ["A", "B"]) assert.ok(!creations.some((item) => item.project === projects.get(key).project && item.projectHere), "The project is still listed");
  });
} catch (error) {
  // Between two cases something needed for the rest did not work: that is a failure too, not a quiet end.
  await app.test("The steps between the cases", { job: "publish-creation", way: "failure" }, () => { throw error; });
} finally {
  await app.finish();
}
