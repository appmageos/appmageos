// The device side of the AppMageOS store against a stand-in portal that speaks the real
// contract (OSPortal's store API): upload-key registration over a signed one-time
// challenge, publish follow-up, installs pinned to the app's store key, the store's copy taking
// over a publisher's own build (provenance), diff updates over the store's repository that stop
// when permissions grow, and the kill list.
import test from "node:test";
import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync, randomUUID, sign, verify } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildPackage, findMkfs, keyIdOf, readEnvelope, signBody, verifyBody, verifyProvenance, MAGIC } from "../src/server/creations/AppImage.js";
import { installPackageFile, listPackages, rollbackPackage, uninstallPackage } from "../src/server/creations/AppPackages.js";
import { fsverityDigestOfFile } from "../src/server/creations/FsVerity.js";
import { CreationPackages } from "../src/server/creations/CreationPackages.js";
import { legacyItem, memoryItems } from "../src/server/creations/PublisherKeys.js";
import { StorePortal } from "../src/server/creations/StorePortal.js";
import { KILL_LIST_CONTEXT } from "../src/server/creations/StoreKillList.js";
import AppStoreService, { bumpVersion, idProblem, keyChallengeText, nextSteps, suggestId } from "../src/server/services/AppStoreService.js";
import { extensionsRoot, removeInstalled } from "../src/server/desktop/UserExtensions.js";
import AppCenterService from "../src/server/services/AppCenterService.js";
import { storeRecord } from "../src/server/services/app-center/StoreSource.js";

const standInVerity = { enable: (file) => fsverityDigestOfFile(file), measure: (file) => fsverityDigestOfFile(file), commit: async () => {} };
const hasErofs = await findMkfs().then(() => true, () => false);
const skip = hasErofs ? false : "mkfs.erofs (erofs-utils) is not installed";
const ID = "local.test.StoreWater";
const BASE = "https://portal.test:4035";

function keyPair(name = "Tester") {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return { privateKey, publicRaw: publicKey.export({ format: "der", type: "spki" }).subarray(12).toString("base64"), name };
}
const rawKey = (publicRaw) => createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(publicRaw, "base64")]), format: "der", type: "spki" });

const filler = (n, seed) => {
  let x = seed;
  const out = Buffer.alloc(n);
  for (let i = 0; i < n; i += 1) { x = (x * 1103515245 + 12345) & 0x7fffffff; out[i] = 97 + (x % 26); }
  return out;
};

async function build(dir, signer, { version, permissions = [], change = 0 }) {
  const folder = path.join(dir, `src-${version}`);
  await mkdir(path.join(folder, "lib"), { recursive: true });
  const manifest = { schemaVersion: 1, id: ID, kind: "web", name: "Store Water", url: "https://water.example.org/", permissions };
  await writeFile(path.join(folder, "app.json"), JSON.stringify(manifest));
  for (let i = 0; i < 20; i += 1) await writeFile(path.join(folder, "lib", `m${i}.js`), filler(16000 + i * 100, i + 1));
  await writeFile(path.join(folder, "main.js"), `// change ${change}\n${filler(20000, 77 + change)}`);
  return buildPackage({ folder, out: path.join(dir, `out-${version}`), id: ID, kind: "web", name: "Store Water", version, manifest, signer });
}

/** What the store does on approval (store-api.md §5): re-sign with the app's store key, keep provenance. */
async function storeSign(file, storeKey) {
  const bytes = await readFile(file);
  const { envelope, imageOffset } = await readEnvelope(file);
  const { body, signature } = envelope;
  const stored = { ...body, publisher: { key: storeKey.publicRaw, keyId: keyIdOf(storeKey.publicRaw), name: body.publisher.name, store: "AppMageOS Store" },
    provenance: { publisher: body.publisher, signature, approvedAt: "2026-12-07T00:00:00.000Z" } };
  const next = { body: stored, signature: signBody(stored, storeKey.privateKey) };
  const head = Buffer.from(JSON.stringify(next));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(head.length);
  return { bytes: Buffer.concat([MAGIC, length, head, bytes.subarray(imageOffset)]), envelope: next, image: bytes.subarray(imageOffset) };
}

/** The kill list as OSPortal serves it: the exact payload text, signed with the store's feed key. */
function signedKillList({ revision, entries }, feedKey) {
  const payload = JSON.stringify({ kind: "appmage-store-kill-list", revision, generatedAt: "2026-12-07T00:00:00.000Z", entries });
  return { schemaVersion: 2, key: feedKey.publicRaw, keyId: keyIdOf(feedKey.publicRaw), payload,
    signature: sign(null, Buffer.from(KILL_LIST_CONTEXT + payload), feedKey.privateKey).toString("base64") };
}

/**
 * A stand-in OSPortal: StoreRpc over /rpc, the public feeds and the repository. Two publishers, as
 * on a test computer (2026-12-08): "Asha" (any email) and "omnix" (omnix@example.test). Upload
 * keys are per publisher and one key can't be registered by two (KEY_TAKEN), as in StoreService.
 */
function fakePortal() {
  const state = { token: "session-token-1", challenges: new Map(), keys: [], submissions: [], calls: [], files: new Map(), catalog: { schemaVersion: 1, revision: 1, apps: [] },
    killList: { revision: 1, entries: [] }, feedKey: keyPair("store feed"), killListDoc: null, downloads: [],
    accounts: { "session-token-1": { publisherId: "pub-1", displayName: "Asha" }, "session-token-2": { publisherId: "pub-2", displayName: "omnix" } } };
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const view = (k) => ({ keyId: k.keyId, publicKey: k.publicKey, label: k.label, status: k.status });
  const keysOf = (who) => state.keys.filter((k) => k.publisherId === who.publisherId).map(view);
  const handlers = {
    "AuthRpc.login": (p) => (p.password === "right" ? { result: { ok: true }, sessionToken: p.identifier === "omnix@example.test" ? "session-token-2" : state.token } : { error: { message: "Invalid credentials." } }),
    "StoreRpc.getProfile": (p, who) => ({ result: { publisherId: who.publisherId, displayName: who.displayName, status: "active", uploadKeys: keysOf(who) } }),
    "StoreRpc.listUploadKeys": (p, who) => ({ result: keysOf(who) }),
    "StoreRpc.createKeyChallenge": (p, who) => {
      const c = { challengeId: randomUUID(), challenge: randomUUID(), publisherId: who.publisherId };
      state.challenges.set(c.challengeId, c);
      return { result: c };
    },
    "StoreRpc.registerUploadKey": (p, who) => {
      const c = state.challenges.get(p.challengeId);
      state.challenges.delete(p.challengeId);
      if (!c || c.publisherId !== who.publisherId || !verify(null, Buffer.from(keyChallengeText(c, p.publicKey)), rawKey(p.publicKey), Buffer.from(p.signature, "base64"))) return { error: { message: "The challenge signature does not verify." } };
      const existing = state.keys.find((k) => k.publicKey === p.publicKey);
      if (existing) return { error: existing.publisherId === who.publisherId ? { code: "KEY_EXISTS", message: "This key is already registered." } : { code: "KEY_TAKEN", message: "This key belongs to another publisher." } };
      const key = { keyId: `k${state.keys.length + 1}`, publicKey: p.publicKey, label: p.label, status: "active", publisherId: who.publisherId };
      state.keys.push(key);
      return { result: view(key) };
    },
    "StoreRpc.revokeUploadKey": (p, who) => {
      const key = state.keys.find((k) => k.keyId === p.keyId && k.publisherId === who.publisherId);
      if (!key) return { error: { code: "NOT_FOUND", message: "No such upload key on your account." } };
      key.status = "revoked";
      return { result: { ok: true, keyId: key.keyId } };
    },
    "StoreRpc.listMyApps": () => ({ result: [{ appId: ID, latest: "1.0.4", versions: [{ version: "1.0.4", status: "published" }] }] }),
    "StoreRpc.submit": (p, who) => {
      if (state.verifySubmits) {
        // As StoreService: the package is signed, and with an active upload key of the publisher sending it.
        const bytes = Buffer.from(p.package, "base64");
        const { body, signature } = JSON.parse(bytes.subarray(12, 12 + bytes.readUInt32BE(8)).toString());
        const key = state.keys.find((k) => k.publicKey === body.publisher?.key);
        if (!verifyBody(body, signature) || !key || key.publisherId !== who.publisherId || key.status !== "active") return { error: { code: "UNKNOWN_UPLOAD_KEY", message: "The package is not signed with one of your registered upload keys." } };
        state.received = [...(state.received || []), { publisherId: who.publisherId, key: body.publisher.key, body, signature }];
      }
      const s = { submissionId: `s${state.submissions.length + 1}`, appId: ID, version: "1.0.5", name: "Store Water", status: "rejected",
        problems: [{ code: "LISTING_DESCRIPTION", message: "The listing has no description.", fix: "Write a one-line description" }], size: Buffer.from(p.package, "base64").length };
      state.submissions.push(s);
      return { result: s };
    },
    "StoreRpc.getSubmission": (p) => ({ result: state.submissions.find((s) => s.submissionId === p.submissionId) }),
    "StoreRpc.getDownload": (p) => { state.downloads.push(p.appId); return { result: { appId: p.appId, packageUrl: `http://elsewhere.example/public/app-center/store/repo/${p.appId}/1.0.0.appmage` } }; },
  };
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    state.calls.push({ host: u.host, path: u.pathname, token: init.headers?.["x-session-token"] || null });
    if (u.pathname === "/rpc") {
      const { method, params } = JSON.parse(init.body);
      const who = state.accounts[init.headers?.["x-session-token"]];
      if (method !== "AuthRpc.login" && !who) return json({ error: { message: "Authentication required: not logged in." } }, 401);
      const handler = handlers[method];
      return json(handler ? handler(params, who) : { error: { message: `no ${method}` } });
    }
    const rel = u.pathname.replace("/public/app-center/store/", "");
    if (rel === "catalog.json") return json(state.catalog);
    // The store signs the list with its feed key (StoreKillList.js); a test may serve its own document.
    if (rel === "kill-list.json") return json(state.killListDoc || signedKillList(state.killList, state.feedKey));
    if (state.files.has(rel)) {
      const v = state.files.get(rel);
      return Buffer.isBuffer(v) ? new Response(v) : json(v);
    }
    return new Response("not found", { status: 404 });
  };
  return { state, fetchImpl };
}

/** Publish a store-signed version into the stand-in portal's repository and catalog. */
async function publishToPortal(portal, storeKey, built, { permissions = [] } = {}) {
  const { bytes, envelope, image } = await storeSign(built.file, storeKey);
  const { body } = envelope;
  const repo = `repo/${ID}`;
  portal.state.files.set(`${repo}/${body.version}.appmage`, bytes);
  portal.state.files.set(`${repo}/${body.version}.json`, envelope);
  let offset = 0;
  for (const [hash, size] of body.chunks) { portal.state.files.set(`${repo}/chunks/${hash}`, image.subarray(offset, offset + size)); offset += size; }
  const versions = [...new Set([...(portal.state.files.get(`${repo}/index.json`)?.versions || []), body.version])];
  portal.state.files.set(`${repo}/index.json`, { id: ID, latest: body.version, versions });
  portal.state.catalog = { schemaVersion: 1, revision: portal.state.catalog.revision + 1, apps: [{ id: ID, kind: "web", name: "Store Water", publisher: { name: "Asha" },
    description: "Water", category: "utilities", screenshots: [], appKey: { key: storeKey.publicRaw, keyId: keyIdOf(storeKey.publicRaw) },
    latest: { version: body.version, size: bytes.length, verityDigest: body.image.verityDigest, imageSha256: body.image.sha256, permissions, packageUrl: `${BASE}/public/app-center/store/${repo}/${body.version}.appmage` },
    repoUrl: `${BASE}/public/app-center/store/${repo}`, versions, rating: { count: 0, average: null } }] };
  return { bytes, envelope };
}

function memorySession() {
  let item = null;
  return { async load() { return item; }, async save(v) { item = v; }, async remove() { const had = Boolean(item); item = null; return had; } };
}

async function harness({ signer = keyPair("Asha"), keyItems = memoryItems([legacyItem(signer)]) } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), "store-device-"));
  const portal = fakePortal();
  const disabled = [];
  const services = { OSConfigurationService: { getSettings: async () => ({}) }, DesktopAppRegistryService: { apps: [], refresh: async () => {} } };
  const appServer = { getService: async (name) => { if (name === "CreationService") return creation; if (services[name]) return services[name]; throw new Error(`no ${name}`); } };
  const creation = {
    appServer, dataHome: () => home, home: () => home, verity: standInVerity, keyItems, gate: { install: async () => null, update: async () => null },
    mounts: { mount: async (p) => ({ path: `/run/x/${p.id}` }), unmount: async () => ({ ok: true }) },
  };
  const packages = new CreationPackages(creation);
  packages.notifyDisabled = async () => {};
  const realDisable = packages.disable.bind(packages);
  packages.disable = async (input) => { disabled.push(input); return realDisable(input); };
  creation.packages = () => packages;
  const store = new AppStoreService(appServer);
  store.sessionStoreOverride = memorySession();
  store.portalUrlOverride = BASE;
  store.fetchImpl = portal.fetchImpl;
  services.AppStoreService = store;
  return { home, portal, store, packages, signer, keyItems, disabled };
}

function storeTasks(store) {
  const tasks = [];
  const runner = {
    createTask() { const task = { id: String(tasks.length), history: [] }; tasks.push(task); return task; },
    updateTask(task) { task.history.push({ phase: task.phase, progress: task.progress, ...task.metadata }); if (task.endTime) task.done?.(task); }, broadcastTasks() {}
  };
  const center = Object.assign(Object.create(AppCenterService.prototype), {
    operationQueue: [], runningOperations: 0, maxConcurrentOperations: 3,
    appServer: { getService: async name => name === "TaskRunnerService" ? runner : store.appServer.getService(name) }
  });
  const run = async (operation, id) => {
    const { taskId } = await center[operation]("store", id);
    const task = tasks[Number(taskId)];
    if (!task.endTime) await new Promise(resolve => { task.done = resolve; });
    if (task.status !== "completed") throw Object.assign(new Error(task.error), { code: task.code });
    return task;
  };
  return { run, tasks, center };
}

test("Store removal follows the installed kind, preserves unrelated entries and retains failures", async t => {
  const { home, store } = await harness();
  t.after(() => rm(home, { recursive: true, force: true }));
  const { run } = storeTasks(store);
  const remove = id => run("uninstall", id);
  const creation = await store.creations();
  const calls = [];
  creation.uninstallApp = async () => assert.fail("desktop content must not call the application uninstaller");
  creation.readState = async (kind, id) => ({ kind, id, trust: "store", publisher: { keyId: "publisher" }, packageVersion: "1" });
  for (const kind of ["widget", "applet"]) {
    const id = "sample-" + kind, folder = path.join(extensionsRoot(home), id);
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, "extension.json"), JSON.stringify({ kind, id, name: "Sample" }));
    await writeFile(path.join(folder, "index.html"), "<p>Sample</p>");
  }
  creation.uninstallInstalled = async ({ kind, id }) => {
    calls.push([kind, id]);
    if (kind === "widget" || kind === "applet") await removeInstalled(home, id);
    return kind !== "theme";
  };
  const apps = Object.fromEntries(["widget", "applet", "experience", "theme"].map(kind =>
    ["sample-" + kind, { kind, version: "1", keyId: "publisher" }]));
  await store.writeInstalls({ apps });
  await Promise.all(["widget", "applet", "experience"].map(kind => remove("sample-" + kind)));
  assert.deepEqual(calls.sort(), [["applet", "sample-applet"], ["experience", "sample-experience"], ["widget", "sample-widget"]]);
  await assert.rejects(remove("sample-theme"), { code: "NOT_VERIFIED" });
  assert.deepEqual(Object.keys((await store.readInstalls()).apps), ["sample-theme"]);
  await assert.rejects(remove("missing"), { code: "NOT_FOUND" });
  assert.equal(calls.length, 4);
});

test("plain helpers: next version, the challenge text and next steps", () => {
  assert.equal(bumpVersion("1.0.9"), "1.0.10");
  assert.equal(bumpVersion("2.3"), "2.4");
  assert.equal(keyChallengeText({ challengeId: "c", challenge: "x", publisherId: "p" }, "K"), "appmage-upload-key:v1\nc\nx\np\nK");
  const rejected = nextSteps({ status: "rejected", problems: [{ message: "m", fix: "Write a description" }] }, { project: "app-water" });
  assert.match(rejected, /Fix: Write a description\. Then publish again \(project app-water\)\. If you think the decision is wrong, you can appeal once\./u);
  assert.doesNotMatch(nextSteps({ status: "rejected", problems: [], appeal: { message: "x" } }), /appeal once/u);
  assert.match(nextSteps({ status: "published", appId: ID, version: "1.0.5" }), /live in the AppMageOS store/u);
});

test("the portal client: store methods only, the session token, sign-in expiry, downloads only from this portal", async () => {
  const { state, fetchImpl } = fakePortal();
  let token = null;
  const portal = new StorePortal({ baseUrl: async () => BASE, token: async () => token, fetchImpl });
  await assert.rejects(portal.rpc("StoreOperatorRpc.listQueue"), { code: "INVALID_COMMAND_INPUT" });
  await assert.rejects(portal.rpc("StoreRpc.getProfile"), { code: "STORE_SIGN_IN_REQUIRED" });
  token = "stale";
  await assert.rejects(portal.rpc("StoreRpc.getProfile"), { code: "STORE_SIGN_IN_REQUIRED" });
  token = state.token;
  assert.equal((await portal.rpc("StoreRpc.getProfile")).publisherId, "pub-1");
  assert.equal(state.calls.at(-1).token, state.token);
  // A download URL naming another host is fetched from this portal, and only under the store's feeds.
  state.files.set("repo/x/1.appmage", Buffer.from("abc"));
  assert.equal((await portal.bytes("http://evil.example/public/app-center/store/repo/x/1.appmage")).toString(), "abc");
  assert.equal(state.calls.at(-1).host, "portal.test:4035");
  await assert.rejects(portal.bytes(`${BASE}/public/other/file`), { code: "BAD_PACKAGE" });
});

test("sign-in keeps only the session in the keyring; sign-out removes it", async () => {
  const { store, portal } = await harness();
  assert.equal((await store.status()).signedIn, false);
  await assert.rejects(store.signIn({ email: "asha@example.test", password: "wrong" }));
  const status = await store.signIn({ email: "asha@example.test", password: "right" });
  assert.equal(status.signedIn, true);
  const saved = await store.sessionStoreOverride.load();
  assert.equal(saved.secret, portal.state.token);
  assert.equal(JSON.stringify(saved).includes("right"), false, "the password is never stored");
  assert.equal((await store.signOut()).removed, true);
  assert.equal((await store.status()).signedIn, false);
});

test("a session made elsewhere is kept only once the store accepts it (the accountSession seam)", async () => {
  const { store, portal } = await harness();
  await assert.rejects(store.useSession({ token: "x".repeat(40) }), { code: "STORE_SIGN_IN_FAILED" });
  assert.equal(await store.sessionStoreOverride.load(), null, "a refused session is not kept");
  const status = await store.useSession({ token: portal.state.token });
  assert.equal(status.signedIn, true);
  assert.equal((await store.sessionStoreOverride.load()).secret, portal.state.token);
});

test("the publisher key is registered once, by signing the portal's one-time challenge", async () => {
  const { store, portal, signer } = await harness();
  await store.signIn({ email: "a@example.test", password: "right" });
  const first = await store.registerKey();
  assert.equal(first.registered, true);
  assert.equal(first.verified, true);
  assert.equal(portal.state.keys[0].publicKey, signer.publicRaw, "the computer's existing key is the first account's");
  const again = await store.registerKey();
  assert.equal(again.already, true);
  assert.equal(portal.state.keys.length, 1);
  assert.equal((await store.status()).uploadKeyRegistered, true);
  // Revoked at the store: the next publish sets up a new key for the account (the old one is kept).
  portal.state.keys[0].status = "revoked";
  assert.equal((await store.status()).uploadKeyRegistered, false);
  const fresh = await store.registerKey();
  assert.equal(fresh.registered, true);
  assert.notEqual(portal.state.keys[1].publicKey, signer.publicRaw);
  const keys = (await store.listPublisherKeys()).keys;
  assert.deepEqual(keys.map((k) => k.status).sort(), ["active", "revoked"]);
});

// ── One publisher key per store account (the computer's one key was registered
// to the first publisher; signed in as "omnix", Publish failed with KEY_TAKEN "This key belongs to another
// publisher") ──

const PNG = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000", "hex").toString("base64");

/** Publish ID through AppStoreService.publish, packaging with the signer publish hands over. */
async function publishable({ store, home }) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "store-keys-"));
  const folder = path.join(home, "projects", "web-store-water", "creation");
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, "creation.json"), JSON.stringify({ kind: "app", id: ID, name: "Store Water", request: "a water tracker" }));
  await writeFile(path.join(folder, "app.json"), JSON.stringify({ schemaVersion: 1, id: ID, kind: "web", name: "Store Water", url: "https://water.example.org/", description: "Water." }));
  const creationService = await store.appServer.getService("CreationService");
  creationService.creationFolder = async () => ({ projectId: "web-store-water", projectRoot: path.dirname(folder), folder });
  const signers = [];
  let n = 0;
  creationService.packages().package = async ({ signer, version }) => {
    signers.push(signer);
    return { ok: true, ...(await build(dir, signer, { version: `${version}-${n}`, change: n++ })) };
  };
  store.listingScreenshots = async () => [PNG];
  return { signers, publish: () => store.publish({ project: "web-store-water" }), dir };
}

test("switching store accounts on one computer: each account publishes with its own key, verified per publisher", { skip }, async () => {
  const { store, portal, home, signer, keyItems } = await harness();
  portal.state.verifySubmits = true;
  const { signers, publish, dir } = await publishable({ store, home });
  await store.signIn({ email: "asha@example.test", password: "right" });
  const asAsha = await publish();
  assert.equal(asAsha.ok, true, asAsha.error);
  await store.signOut();
  await store.signIn({ email: "omnix@example.test", password: "right" });
  const asOmnix = await publish();
  assert.equal(asOmnix.ok, true, asOmnix.error);
  assert.equal(asOmnix.uploadKey, "registered now");
  // The store received one package from each publisher, each signed with that publisher's own upload key.
  const [first, second] = portal.state.received;
  assert.deepEqual([first.publisherId, second.publisherId], ["pub-1", "pub-2"]);
  assert.equal(first.key, signer.publicRaw, "the computer's existing key stays Asha's");
  assert.notEqual(second.key, first.key, "omnix signs with a key of its own");
  for (const r of portal.state.received) assert.ok(verifyBody(r.body, r.signature));
  assert.deepEqual(portal.state.keys.map((k) => [k.publisherId, k.publicKey === signer.publicRaw]), [["pub-1", true], ["pub-2", false]]);
  assert.equal(signers[1].publicRaw, second.key);
  // Back to Asha: her own key again, nothing new registered.
  await store.signOut();
  await store.signIn({ email: "asha@example.test", password: "right" });
  const again = await publish();
  assert.equal(again.ok, true, again.error);
  assert.equal(again.uploadKey, "already registered");
  assert.equal(portal.state.received.at(-1).key, signer.publicRaw);
  assert.equal(portal.state.keys.length, 2);
  // The Wallet holds both keys, each bound to its account; the private halves never leave it.
  assert.equal(keyItems.items.length, 2);
  const listed = await store.listPublisherKeys();
  assert.deepEqual(listed.keys.map((k) => [k.account?.displayName, k.status, k.current]), [["Asha", "active", true], ["omnix", "active", false]]);
  assert.equal(JSON.stringify(listed).includes("PRIVATE KEY"), false);
  await rm(dir, { recursive: true, force: true });
});

test("migration: the one key from before stays with the publisher it is registered to; installs pinned to it keep updating", { skip }, async () => {
  const { store, portal, home, signer, keyItems, packages } = await harness();
  // As on the test computer: the existing key is registered to Asha already.
  portal.state.keys.push({ keyId: "k1", publicKey: signer.publicRaw, label: "AppMageOS on test", status: "active", publisherId: "pub-1" });
  const dir = await mkdtemp(path.join(os.tmpdir(), "store-keys-migrate-"));
  const v1 = await build(dir, signer, { version: "1.0.0" });
  await installPackageFile({ home, file: v1.file, trust: "local", verity: standInVerity });
  await store.signIn({ email: "omnix@example.test", password: "right" });
  const omnix = await store.registerKey();
  assert.equal(omnix.registered, true);
  assert.equal(omnix.account, "omnix");
  assert.notEqual(portal.state.keys[1].publicKey, signer.publicRaw);
  assert.equal(keyItems.items.length, 2, "the old key is never deleted");
  // Local builds keep signing with the old key, so the install pinned to it still updates.
  assert.equal((await packages.signer()).publicRaw, signer.publicRaw);
  const { signer: deploySigner, rotation } = await packages.deploySigner(ID);
  assert.equal(deploySigner.publicRaw, signer.publicRaw);
  assert.equal(rotation, null);
  const v2 = await build(dir, deploySigner, { version: "1.0.1", change: 1 });
  assert.equal((await installPackageFile({ home, file: v2.file, trust: "local", verity: standInVerity })).app.publisher, keyIdOf(signer.publicRaw));
  // omnix's key can't take over an app pinned to Asha's key on its own: pinning stays per publisher.
  const omnixSigner = await (await packages.publisherKeys()).byKeyId(omnix.keyId);
  const foreign = await build(dir, omnixSigner, { version: "1.0.2", change: 2 });
  await assert.rejects(installPackageFile({ home, file: foreign.file, trust: "local", verity: standInVerity }), { code: "KEY_CHANGED" });
  // Asha signs in: the old key is found registered to her and bound to her account.
  await store.signOut();
  await store.signIn({ email: "asha@example.test", password: "right" });
  const asha = await store.registerKey();
  assert.equal(asha.already, true);
  assert.equal(asha.keyId, keyIdOf(signer.publicRaw));
  const listed = (await store.listPublisherKeys()).keys;
  const old = listed.find((k) => k.keyId === keyIdOf(signer.publicRaw));
  assert.deepEqual([old.account.displayName, old.status, old.installedApps, old.usedForLocalBuilds], ["Asha", "active", 1, true]);
  // After omnix publishes this app, a deploy here signs with omnix's key and carries a rotation
  // signed by the old one, so the store copy (provenance omnix) can take over later.
  await store.rememberSubmission({ appId: ID }, "web-store-water", omnix.keyId);
  const handover = await packages.deploySigner(ID);
  assert.equal(handover.signer.keyId, omnix.keyId);
  await build(dir, handover.signer, { version: "1.0.3", change: 3 });
  const rotated = await buildPackage({ folder: path.join(dir, "src-1.0.3"), out: path.join(dir, "rot"), id: ID, kind: "web", name: "Store Water", version: "1.0.3",
    manifest: JSON.parse(await readFile(path.join(dir, "src-1.0.3", "app.json"), "utf8")), signer: handover.signer, rotation: handover.rotation });
  const installed = await installPackageFile({ home, file: rotated.file, trust: "local", verity: standInVerity });
  assert.equal(installed.app.publisher, omnix.keyId);
  await rm(dir, { recursive: true, force: true });
});

test("KEY_TAKEN is explained with the fix, and the fix sets the old key aside (kept) for a new one", async () => {
  const { store, portal, keyItems } = await harness();
  await store.signIn({ email: "omnix@example.test", password: "right" });
  // A key from before that no publisher claimed: omnix gets it.
  const first = await store.registerKey();
  assert.equal(first.migrated, true);
  // The store's records change under us: that key is now registered to Asha only.
  portal.state.keys[0].publisherId = "pub-1";
  const refused = await store.registerKey().catch((error) => error);
  assert.equal(refused.code, "KEY_TAKEN");
  assert.match(refused.message, /belongs to another publisher/u);
  assert.match(refused.next, /new key/u);
  const fixed = await store.registerKey({ newKey: true });
  assert.equal(fixed.registered, true);
  assert.notEqual(fixed.keyId, first.keyId);
  assert.equal(keyItems.items.length, 2, "the old key is kept");
  const listed = (await store.listPublisherKeys()).keys;
  assert.deepEqual(listed.map((k) => k.status), ["elsewhere", "active"]);
  // The dialog: KEY_TAKEN shows plainly with "Set up a new key", which registers a new key and returns to the review.
  const { PublishFlow, publishFailure } = await import("../../app-center/src/client/StoreViews.js");
  const t = (s, vars = {}) => s.replace(/\{(\w+)\}/gu, (m, k) => vars[k] ?? m);
  assert.equal(publishFailure({ code: "KEY_TAKEN" }, t).action, "new-key");
  const calls = [];
  const host = { t, escape: (v) => String(v ?? ""), setStatus: () => {},
    rpc: async (method, params) => {
      calls.push([method, params]);
      if (method === "AppStoreRpc.prepare") return { ok: true, id: ID, kind: "web", name: "Store Water", categories: ["utilities"], category: "utilities", permissions: [], uploadKeyRegistered: true, screenshots: { count: 1, source: "listing", previews: ["a"] }, blockers: [] };
      if (method === "AppStoreRpc.publish") return { ok: false, code: "KEY_TAKEN", error: "taken" };
      return { ok: true, registered: true };
    } };
  const view = { host, t, esc: host.escape, nameOf: (c) => c.name, categoryLabel: (c) => c, paintFlow: () => {}, afterPublish: async () => {} };
  const flow = new PublishFlow(view, { id: ID, name: "Store Water", project: "web-store-water" });
  await flow.load();
  await flow.send({});
  assert.equal(flow.phase, "failed");
  assert.match(flow.html(), /belongs to another publisher/u);
  assert.match(flow.html(), /data-flow="new-key"/u);
  await flow.newKey();
  assert.deepEqual(calls.slice(-2).map((c) => c[0]), ["AppStoreRpc.registerKey", "AppStoreRpc.prepare"]);
  assert.deepEqual(calls.at(-2)[1], { newKey: true });
  assert.equal(flow.phase, "review");
});

test("a first publish sets up this account's key inside Publish, with its own progress text", async () => {
  const { PublishFlow } = await import("../../app-center/src/client/StoreViews.js");
  const t = (s) => s;
  const labels = [];
  const calls = [];
  const host = { t, escape: (v) => String(v ?? ""), setStatus: () => {},
    runWithProgress: async (button, label, fn) => { labels.push(label); const value = await fn(); return { ok: value?.ok !== false, value }; },
    rpc: async (method) => {
      calls.push(method);
      if (method === "AppStoreRpc.prepare") return { ok: true, id: ID, kind: "web", name: "Store Water", categories: ["utilities"], category: "utilities", permissions: [], uploadKeyRegistered: false, screenshots: { count: 1, source: "listing", previews: ["a"] }, blockers: [] };
      if (method === "AppStoreRpc.publish") return { ok: true, submission: { submissionId: "s1", appId: ID, version: "1.0.5", status: "in-review" } };
      return { ok: true, registered: true };
    } };
  const flow = new PublishFlow({ host, t, esc: host.escape, nameOf: (c) => c.name, categoryLabel: (c) => c, paintFlow: () => {}, afterPublish: async () => {} }, { id: ID, name: "Store Water", project: "web-store-water" });
  await flow.load();
  await flow.send({});
  assert.deepEqual(labels, ["Setting up publishing on this computer…", "Checking, packaging and sending to the store…"]);
  assert.deepEqual(calls, ["AppStoreRpc.prepare", "AppStoreRpc.registerKey", "AppStoreRpc.publish"]);
  assert.equal(flow.phase, "done");
});

test("revoke: at the store for the signed-in account's key, kept in the Wallet; another account's key needs that account", async () => {
  const { store, portal, keyItems } = await harness();
  await store.signIn({ email: "asha@example.test", password: "right" });
  const asha = await store.registerKey();
  await store.signOut();
  await store.signIn({ email: "omnix@example.test", password: "right" });
  const omnix = await store.registerKey();
  await assert.rejects(store.revokePublisherKey({ keyId: asha.keyId }), { code: "SIGN_IN_AS_OWNER" });
  const revoked = await store.revokePublisherKey({ keyId: omnix.keyId });
  assert.deepEqual([revoked.verified, revoked.revokedAtStore], [true, true]);
  assert.equal(portal.state.keys.find((k) => k.publisherId === "pub-2").status, "revoked");
  assert.equal(keyItems.items.length, 2, "a revoked key stays in the Wallet");
  assert.equal((await store.status()).uploadKeyRegistered, false);
  // The next publish as omnix makes a new key.
  const next = await store.registerKey();
  assert.equal(next.registered, true);
  assert.notEqual(next.keyId, omnix.keyId);
  await assert.rejects(store.revokePublisherKey({ keyId: "0".repeat(32) }), { code: "NOT_FOUND" });
});

// ── The publish dialog (Water Tracker as omnix: "Take screenshots" showed
// nothing, "Add your own" did nothing, "some validation is failing") ──

test("an id the store would refuse is fixed in the dialog: prepare names it and suggests one, changeId rewrites it", async () => {
  assert.equal(idProblem("web", "org.appmage.WaterTracker").code, "SYSTEM_ID");
  assert.equal(idProblem("app", "water-tracker").code, "INVALID_ID");
  assert.equal(idProblem("app", "local.me.WaterTracker"), null);
  assert.equal(idProblem("theme", "ocean-dusk"), null);
  assert.equal(idProblem("theme", "ocean.dusk"), null);
  assert.equal(idProblem("widget", "ocean.dusk").code, "INVALID_ID");
  assert.equal(idProblem("applet", suggestId("applet", { name: "x".repeat(80) })), null);
  assert.equal(suggestId("web", { name: "Water Tracker" }, "alex"), "local.alex.WaterTracker");
  assert.equal(idProblem("web", suggestId("web", { name: "  ", id: "org.appmage.x" }, "9")), null);
  const { store, home } = await harness();
  await store.signIn({ email: "omnix@example.test", password: "right" });
  const folder = path.join(home, "projects", "app-org-appmage-watertracker", "creation");
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, "creation.json"), JSON.stringify({ kind: "app", id: "org.appmage.WaterTracker", name: "Water Tracker", request: "a water tracker" }));
  await writeFile(path.join(folder, "app.json"), JSON.stringify({ schemaVersion: 1, id: "org.appmage.WaterTracker", kind: "web", name: "Water Tracker", url: "https://water.example.org/" }));
  const creationService = await store.appServer.getService("CreationService");
  creationService.creationFolder = async () => ({ projectId: "app-org-appmage-watertracker", projectRoot: path.dirname(folder), folder });
  creationService.list = async () => ({ creations: [{ id: "local.me.Taken", project: "other" }] });
  const prepared = await store.prepare({ project: "app-org-appmage-watertracker" });
  const blocker = prepared.blockers.find((b) => b.code === "SYSTEM_ID");
  assert.equal(blocker.fix, "change-id");
  assert.match(prepared.suggestedId, /^local\.[a-z0-9-]+\.WaterTracker$/u);
  assert.equal(prepared.installed, false, "the dialog offers to install it before taking pictures");
  await assert.rejects(store.changeId({ project: "app-org-appmage-watertracker", id: "com.appmage.Water" }), { code: "SYSTEM_ID" });
  await assert.rejects(store.changeId({ project: "app-org-appmage-watertracker", id: "local.me.Taken" }), { code: "ID_IN_USE" });
  const changed = await store.changeId({ project: "app-org-appmage-watertracker", id: "local.omnix.WaterTracker" });
  assert.deepEqual([changed.verified, changed.previousId], [true, "org.appmage.WaterTracker"]);
  assert.equal(JSON.parse(await readFile(path.join(folder, "app.json"), "utf8")).id, "local.omnix.WaterTracker");
  assert.ok(!(await store.prepare({ project: "app-org-appmage-watertracker" })).blockers.some((b) => b.fix === "change-id"));
  // Not installed: Take screenshots says so in plain words, with the fix (install it here).
  const refused = await store.captureScreenshots({ project: "app-org-appmage-watertracker" }).catch((error) => error);
  assert.equal(refused.code, "NOT_INSTALLED");
  const { publishFailure } = await import("../../app-center/src/client/StoreViews.js");
  assert.equal(publishFailure({ code: "NOT_INSTALLED" }, (x) => x).action, "install");
  assert.equal(publishFailure({ code: "SYSTEM_ID" }, (x) => x).action, "change-id");
});

test("the dialog shows each screenshot action's answer where the pictures are, and fixes run from it", async () => {
  const { PublishFlow } = await import("../../app-center/src/client/StoreViews.js");
  const t = (s, vars = {}) => s.replace(/\{(\w+)\}/gu, (m, k) => vars[k] ?? m);
  const calls = [];
  let shots = 0;
  let id = "org.appmage.WaterTracker";
  const host = { t, escape: (v) => String(v ?? ""), setStatus: () => {},
    rpc: async (method, params) => {
      calls.push([method, params]);
      if (method === "AppStoreRpc.prepare") {
        return { ok: true, id, kind: "web", name: "Water Tracker", categories: ["utilities"], category: "utilities", permissions: [], installed: calls.some((c) => c[0] === "CreationRpc.deploy"), suggestedId: "local.me.WaterTracker",
          screenshots: { count: shots, source: shots ? "listing" : "none", canCapture: true, max: 5, previews: Array.from({ length: shots }, () => "data:image/png;base64,AA") },
          blockers: id.startsWith("org.") ? [{ code: "SYSTEM_ID", message: "reserved", fix: "change-id" }] : [] };
      }
      if (method === "AppStoreRpc.changeId") { id = params.id; return { ok: true, id: params.id }; }
      if (method === "AppStoreRpc.captureScreenshots") { shots += 1; return { ok: true, saved: ["x"] }; }
      return { ok: true };
    } };
  const painted = [];
  const view = { host, t, esc: host.escape, nameOf: (c) => c.name, categoryLabel: (c) => c, paintFlow: (flow) => painted.push(flow.phase), afterPublish: async () => {} };
  const flow = new PublishFlow(view, { id, name: "Water Tracker", project: "app-org-appmage-watertracker" });
  await flow.load();
  let html = flow.html();
  assert.match(html, /name="newId"[^>]*value="local\.me\.WaterTracker"/u);
  assert.match(html, /data-flow="change-id"/u);
  assert.match(html, /data-flow="install"/u, "not installed: install it here instead of a capture that can only fail");
  assert.doesNotMatch(html, /data-flow="take-shots"/u);
  await flow.fixAction("change-id", { id: "local.me.WaterTracker" });
  assert.deepEqual(calls.find((c) => c[0] === "AppStoreRpc.changeId")[1], { project: "app-org-appmage-watertracker", id: "local.me.WaterTracker" });
  await flow.fixAction("install");
  html = flow.html();
  assert.doesNotMatch(html, /data-flow="change-id"/u);
  assert.match(html, /data-flow="take-shots"/u);
  painted.length = 0;
  await flow.screenshots("take");
  assert.ok(!painted.includes("loading"), "the dialog is not blanked while it refreshes");
  html = flow.html();
  assert.match(html, /1 screenshot added/u);
  assert.match(html, /class="ac-publish-shot"/u);
  // A send without a description says so at the field.
  flow.data.description = "";
  await flow.send({ description: "" });
  assert.match(flow.html(), /needs a description/u);
  assert.ok(!calls.some((c) => c[0] === "AppStoreRpc.publish"));
});

test("Add your own opens the system file picker: the app SDK's openResourcePicker exists and returns the choice", async () => {
  const { openResourcePicker } = await import("../src/client/components/OsResourcePicker.js").catch(async () => ({}));
  assert.equal(typeof openResourcePicker, "function", "@appmage/app-sdk/resource-picker re-exports it");
  const sdk = await readFile(new URL("../../../packages/app-sdk/src/client/resource-picker.js", import.meta.url), "utf8");
  assert.match(sdk, /export \{ openResourcePicker \} from "\/components\/OsResourcePicker\.js"/u);
  const opened = [];
  const host = { config: { appId: "org.appmage.AppCenter" }, transients: { open: async (request) => { opened.push(request); return { closed: Promise.resolve({ action: "confirm", payload: { path: "/home/me/Pictures/a.png" } }) }; } } };
  assert.deepEqual(await openResourcePicker(host, { title: "Pick", fileFilter: [".png"], startPath: "~/Pictures" }), { path: "/home/me/Pictures/a.png", paths: ["/home/me/Pictures/a.png"] });
  assert.deepEqual([opened[0].component, opened[0].props.mode, opened[0].props.filters, opened[0].source.appId], ["resource_picker", "open-file", [".png"], "org.appmage.AppCenter"]);
  const cancelled = { config: {}, transients: { open: async () => ({ closed: Promise.resolve({ action: "cancel" }) }) } };
  assert.equal(await openResourcePicker(cancelled, {}), null);
});

test("a store copy with valid provenance takes over the publisher's own build; a forged one can't", { skip }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "store-handover-"));
  const home = path.join(dir, "home");
  const own = keyPair("Asha");
  const storeKey = keyPair("store");
  const built = await build(dir, own, { version: "1.0.0" });
  await installPackageFile({ home, file: built.file, trust: "local", policy: { allowUnsigned: true }, verity: standInVerity });
  // A store copy whose provenance is someone else's signature over the same app: refused.
  const other = keyPair("Mallory");
  const forgedBuilt = await build(dir, other, { version: "1.0.1", change: 1 });
  const forged = await storeSign(forgedBuilt.file, storeKey);
  forged.envelope.body.provenance.publisher = own.publisher || { key: own.publicRaw, keyId: keyIdOf(own.publicRaw), name: "Asha" };
  const forgedFile = path.join(dir, "forged.appmage");
  const restamped = { ...forged.envelope.body };
  const forgedEnvelope = { body: restamped, signature: signBody(restamped, storeKey.privateKey) };
  const head = Buffer.from(JSON.stringify(forgedEnvelope));
  const len = Buffer.alloc(4); len.writeUInt32BE(head.length);
  await writeFile(forgedFile, Buffer.concat([MAGIC, len, head, forged.image]));
  assert.equal(verifyProvenance(restamped), false);
  await assert.rejects(installPackageFile({ home, file: forgedFile, trust: "store", verity: standInVerity }), { code: "KEY_CHANGED" });
  // The real store copy of the publisher's own upload: accepted, pinned to the store key from now on.
  const real = await storeSign((await build(dir, own, { version: "1.0.2", change: 2 })).file, storeKey);
  assert.equal(verifyProvenance(real.envelope.body), true);
  const realFile = path.join(dir, "real.appmage");
  await writeFile(realFile, real.bytes);
  const installed = await installPackageFile({ home, file: realFile, trust: "store", verity: standInVerity });
  assert.equal(installed.app.publisher, keyIdOf(storeKey.publicRaw));
  const state = JSON.parse(await readFile(path.join(home, "appmage", "apps", ID, "state.json"), "utf8"));
  assert.equal(state.trust, "store");
  assert.equal(state.publisher.provenance, keyIdOf(own.publicRaw));
  await rollbackPackage({ home, id: ID, verity: standInVerity });
  const [restored] = await listPackages(home);
  assert.equal(restored.trust, "local");
  assert.equal(restored.publisher, keyIdOf(own.publicRaw));
  await rollbackPackage({ home, id: ID, verity: standInVerity });
  assert.equal((await listPackages(home))[0].trust, "store");
  // And the publisher may go back to their own build on their own computer.
  const back = await build(dir, own, { version: "1.0.3", change: 3 });
  assert.equal((await installPackageFile({ home, file: back.file, trust: "local", verity: standInVerity })).app.publisher, keyIdOf(own.publicRaw));
  await rm(dir, { recursive: true, force: true });
});

test("install from the store: pinned to the listed store key; a package under another key is refused", { skip }, async () => {
  const { home, portal, store } = await harness();
  const dir = await mkdtemp(path.join(os.tmpdir(), "store-install-"));
  const storeKey = keyPair("store");
  await publishToPortal(portal, storeKey, await build(dir, keyPair("Asha"), { version: "1.0.0" }));
  // Listed under another store key than the package carries: nothing installed.
  const listed = portal.state.catalog.apps[0].appKey;
  portal.state.catalog.apps[0].appKey = { key: keyPair().publicRaw, keyId: "0".repeat(32) };
  await assert.rejects(store.install({ appId: ID }), { code: "BAD_SIGNATURE" });
  assert.equal((await listPackages(home)).length, 0);
  portal.state.catalog.apps[0].appKey = listed;
  const entry = portal.state.catalog.apps[0];
  for (const [target, field, value] of [[entry, "kind", "theme"], [entry.latest, "version", "1.0.1"],
    [entry.latest, "imageSha256", "0".repeat(64)]]) {
    const original = target[field];
    target[field] = value;
    await assert.rejects(store.install({ appId: ID }), { code: "BAD_PACKAGE" });
    assert.equal((await listPackages(home)).length, 0);
    target[field] = original;
  }
  // Signed out: installs from the catalog's package (no install record, so no rating).
  const done = await store.install({ appId: ID });
  assert.equal(done.verified, true);
  assert.equal(done.storeKey, listed.keyId);
  assert.deepEqual(portal.state.downloads, []);
  const [app] = await listPackages(home);
  assert.equal(app.trust, "store");
  const found = (await store.search({ query: "water" })).apps[0];
  assert.equal(found.installed, true);
  assert.equal(storeRecord(found).installed, true);
  assert.equal(storeRecord(found).contentType, "app");
  await rm(dir, { recursive: true, force: true });
});

test("a power cut between an installation and the Store's list loses nothing: the app is listed, updated, withdrawn and removed", { skip }, async () => {
  const { home, portal, store } = await harness();
  const dir = await mkdtemp(path.join(os.tmpdir(), "store-unlisted-"));
  const key = keyPair("Asha"), storeKey = keyPair("store");
  await publishToPortal(portal, storeKey, await build(dir, key, { version: "1.0.0" }));
  await store.install({ appId: ID });
  await store.changeInstalls((state) => { delete state.apps[ID]; });
  const creation = await store.appServer.getService("CreationService");
  const { default: CreationService } = await import("../src/server/services/CreationService.js");
  Object.assign(creation, { uninstallApp: CreationService.prototype.uninstallApp, readState: async () => null,
    refreshRegistry: async () => {}, closeRemovedAppWindows: async () => 0, unpinRemovedApp: async () => [] });
  assert.equal((await store.installed())[ID].version, "1.0.0");
  assert.equal((await store.installed())[ID].keyId, portal.state.catalog.apps[0].appKey.keyId);
  await publishToPortal(portal, storeKey, await build(dir, key, { version: "1.0.1", change: 1 }));
  assert.equal((await store.update({ appId: ID })).to, "1.0.1");
  assert.equal((await store.installed())[ID].version, "1.0.1");
  portal.state.killList.revision += 1;
  portal.state.killList.entries = [{ appId: ID, version: null, state: "pulled", reason: "test", at: new Date().toISOString() }];
  assert.equal((await store.pollKillList()).disabled.length, 1, "a withdrawn app is turned off even when it is missing from the list");
  await store.uninstall({ appId: ID });
  assert.equal((await listPackages(home)).length, 0);
  await assert.rejects(store.uninstall({ appId: ID }), { code: "NOT_FOUND" });
  await rm(dir, { recursive: true, force: true });
});

test("store updates fetch only missing chunks over the store's repository and stop when permissions grow", { skip }, async () => {
  const { home, portal, store } = await harness();
  const dir = await mkdtemp(path.join(os.tmpdir(), "store-update-"));
  const storeKey = keyPair("store");
  const asha = keyPair("Asha");
  await publishToPortal(portal, storeKey, await build(dir, asha, { version: "1.0.0" }));
  await store.signIn({ email: "a@example.test", password: "right" });
  await store.install({ appId: ID });
  assert.deepEqual(portal.state.downloads, [ID], "signed in: the install is recorded (getDownload)");
  assert.equal((await store.updates()).updates.length, 0);

  await publishToPortal(portal, storeKey, await build(dir, asha, { version: "1.0.1", change: 1 }));
  assert.equal((await store.updates()).updates[0].latest, "1.0.1");
  store.catalogCache = null;
  assert.equal((await store.details({ appId: ID })).app.updateAvailable, true, "App Center's details offer the update");
  const before = portal.state.calls.length;
  const updated = await store.update({ appId: ID });
  assert.equal(updated.updated, true);
  assert.equal(updated.to, "1.0.1");
  assert.ok(updated.fetchedBytes < updated.fullSize / 2, `fetched ${updated.fetchedBytes} of ${updated.fullSize}`);
  assert.ok(portal.state.calls.slice(before).every((c) => c.host === "portal.test:4035"));
  assert.equal((await store.search()).apps[0].installedVersion, "1.0.1");

  await publishToPortal(portal, storeKey, await build(dir, asha, { version: "1.0.2", change: 2, permissions: ["notifications"] }), { permissions: ["notifications"] });
  await assert.rejects(store.update({ appId: ID }), (error) => error.code === "PERMISSIONS_ADDED" && error.added.includes("notifications"));
  assert.equal((await listPackages(home))[0].packageVersion, "1.0.1", "nothing changed");
  // A newer version that wants more appears between the question and the yes: the yes was for notifications only.
  await publishToPortal(portal, storeKey, await build(dir, asha, { version: "1.0.3", change: 3, permissions: ["notifications", "camera"] }), { permissions: ["notifications", "camera"] });
  store.catalogCache = null;
  await assert.rejects(store.update({ appId: ID, acceptPermissions: ["notifications"] }), (error) => error.code === "PERMISSIONS_ADDED" && ["camera", "notifications"].every((name) => error.added.includes(name)));
  await assert.rejects(store.update({ appId: ID, acceptPermissions: true }), { code: "PERMISSIONS_ADDED" });
  assert.equal((await listPackages(home))[0].packageVersion, "1.0.1", "still nothing changed");
  assert.equal((await store.update({ appId: ID, acceptPermissions: ["notifications", "camera"] })).to, "1.0.3");
  store.catalogCache = null;
  assert.equal((await store.details({ appId: ID })).app.updateAvailable, false);
  await rm(dir, { recursive: true, force: true });
});

test("the kill list turns a pulled store app off once, keeping its data", { skip }, async () => {
  const { home, portal, store, disabled } = await harness();
  const dir = await mkdtemp(path.join(os.tmpdir(), "store-kill-"));
  await publishToPortal(portal, keyPair("store"), await build(dir, keyPair("Asha"), { version: "1.0.0" }));
  await store.install({ appId: ID });
  const kill = portal.state.killList;
  const pull = (appId, at, extra = {}) => ({ appId, version: null, state: "pulled", reason: "x", at, ...extra });
  kill.entries = [pull("local.other.App", "t0"), pull(ID, "t1", { version: "9.9.9", reason: "other version" })];
  assert.deepEqual((await store.pollKillList()).disabled, []);
  kill.revision += 1;
  kill.entries.push(pull(ID, "t2", { reason: "Sends your data to a third party" }));
  const result = await store.pollKillList();
  assert.equal(result.verified, true);
  assert.deepEqual(result.disabled.map((d) => d.appId), [ID]);
  assert.match(disabled[0].reason, /Pulled from the AppMageOS store: Sends your data/u);
  assert.ok((await listPackages(home))[0].disabled);
  // The person turned it back on: the same pull is not applied again.
  await store.packages().then((p) => p.enable({ appId: ID }));
  assert.deepEqual((await store.pollKillList()).disabled, []);
  // Pulled again, then restored by the store with an explicit "restored" entry: its own turn-off is undone.
  kill.revision += 1;
  kill.entries.push(pull(ID, "t3", { reason: "Again" }));
  assert.deepEqual((await store.pollKillList()).disabled.map((d) => d.appId), [ID]);
  kill.revision += 1;
  kill.entries = [...kill.entries.filter((e) => e.appId !== ID || e.version), { appId: ID, version: null, state: "restored", reason: "", at: "t3r" }];
  assert.deepEqual((await store.pollKillList()).restored, [{ appId: ID }]);
  assert.equal((await listPackages(home))[0].disabled, undefined, "back on");
  // One the person turned off stays off.
  await store.packages().then((p) => p.disable({ appId: ID, reason: "mine", by: "person" }));
  assert.deepEqual((await store.pollKillList()).restored, []);
  assert.equal((await listPackages(home))[0].disabled.by, "person");
  await store.packages().then((p) => p.enable({ appId: ID }));
  // A pulled widget is removed, not left running.
  const removedIds = [];
  const creation = await store.creations();
  const folder = path.join(extensionsRoot(home), "clock");
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, "extension.json"), JSON.stringify({ kind: "widget", id: "clock", name: "Clock" }));
  await writeFile(path.join(folder, "index.html"), "<p>Clock</p>");
  let keyId = "replacement";
  creation.readState = async (kind, id) => ({ kind, id, trust: "store", publisher: { keyId }, packageVersion: "1.0.0" });
  creation.uninstallInstalled = async ({ kind, id }) => {
    removedIds.push(`${kind}:${id}`);
    await removeInstalled(home, id);
    return true;
  };
  const state = await store.readInstalls();
  state.apps["clock"] = { kind: "widget", name: "Clock", version: "1.0.0", keyId: "k" };
  await store.writeInstalls(state);
  kill.revision += 1;
  kill.entries.push(pull("clock", "t4", { reason: "Mines coins" }));
  assert.deepEqual((await store.pollKillList()).removed, []);
  assert.deepEqual(removedIds, []);
  assert.ok((await store.readInstalls()).apps.clock);
  keyId = "k";
  assert.deepEqual((await store.pollKillList()).removed.map((r) => r.appId), ["clock"]);
  assert.deepEqual(removedIds, ["widget:clock"]);
  assert.equal((await store.readInstalls()).apps["clock"], undefined);
  await rm(dir, { recursive: true, force: true });
});

test("the kill list is refused unless signed by the pinned store key, current and well formed; absence restores nothing", { skip }, async () => {
  const { home, portal, store } = await harness();
  const dir = await mkdtemp(path.join(os.tmpdir(), "store-kill-sec-"));
  await publishToPortal(portal, keyPair("store"), await build(dir, keyPair("Asha"), { version: "1.0.0" }));
  await store.install({ appId: ID });
  const kill = portal.state.killList;
  kill.revision = 5;
  kill.entries = [{ appId: ID, version: null, state: "pulled", reason: "Malware", at: "t1" }];
  const first = await store.pollKillList();
  assert.deepEqual(first.disabled.map((d) => d.appId), [ID]);
  const pinned = (await store.readInstalls()).killListKey;
  assert.equal(pinned.key, portal.state.feedKey.publicRaw, "the feed key is pinned on first use");
  // An empty (but validly signed) list restores nothing: only an explicit "restored" entry does.
  kill.revision = 6;
  kill.entries = [];
  assert.deepEqual((await store.pollKillList()).restored, []);
  assert.ok((await listPackages(home))[0].disabled, "absence never restores");
  const settled = JSON.stringify(await store.readInstalls());

  const refusedWith = async (doc, code) => {
    portal.state.killListDoc = doc;
    await assert.rejects(() => store.pollKillList(), (e) => e.code === code, code);
    assert.ok((await listPackages(home))[0].disabled, "the pulled app stays off");
    assert.equal(JSON.stringify(await store.readInstalls()), settled, "nothing changed");
  };
  const restore = { revision: 7, entries: [{ appId: ID, version: null, state: "restored", reason: "", at: "t2" }] };
  // Unsigned (the old format), or an unsigned list in the new shape.
  await refusedWith({ schemaVersion: 1, revision: 9, entries: [] }, "BAD_KILL_LIST");
  const good = signedKillList(restore, portal.state.feedKey);
  await refusedWith({ ...good, signature: undefined }, "BAD_KILL_LIST");
  // Tampered: the payload changed after signing (a restore smuggled in).
  const tamperedFrom = signedKillList({ revision: 7, entries: [] }, portal.state.feedKey);
  await refusedWith({ ...tamperedFrom, payload: good.payload }, "BAD_KILL_LIST");
  // Signed, but by another key (a forged list with its own key).
  await refusedWith(signedKillList(restore, keyPair("attacker")), "KILL_LIST_KEY_CHANGED");
  // Rolled back: a correctly signed but older list.
  await refusedWith(signedKillList({ revision: 3, entries: [] }, portal.state.feedKey), "KILL_LIST_ROLLBACK");
  // Malformed: signed, but not a kill list / bad entries.
  await refusedWith(signedKillList({ revision: 8, entries: [{ appId: ID, state: "gone" }] }, portal.state.feedKey), "BAD_KILL_LIST");
  portal.state.killListDoc = { schemaVersion: 2, garbage: true };
  await assert.rejects(() => store.pollKillList(), (e) => e.code === "BAD_KILL_LIST");

  // The genuine restore applies.
  portal.state.killListDoc = good;
  assert.deepEqual((await store.pollKillList()).restored, [{ appId: ID }]);
  assert.equal((await listPackages(home))[0].disabled, undefined);
  await rm(dir, { recursive: true, force: true });
});

test("publish follow-up: submissions carry the fix as next steps, and the fix request names the project", async () => {
  const { store, portal } = await harness();
  await store.signIn({ email: "a@example.test", password: "right" });
  portal.state.submissions.push({ submissionId: "s9", appId: ID, version: "1.0.5", name: "Store Water", status: "rejected", reason: "Screenshots show another app.",
    problems: [{ code: "LISTING", message: "The listing has no description.", fix: "Write a one-line description" }] });
  await store.rememberSubmission({ appId: ID }, "app-store-water");
  const fix = await store.fixRequest({ submissionId: "s9" });
  assert.equal(fix.project, "app-store-water");
  assert.match(fix.request, /rejected Store Water 1\.0\.5 \(project app-store-water\)/u);
  assert.match(fix.request, /Write a one-line description/u);
  assert.match(fix.request, /Reviewer: Screenshots show another app\./u);
  // Fix with the Assistant: the conversation starts with that request and the Assistant opens on it.
  const conversed = [], launched = [];
  const services = { AIAgentService: { converse: async (threadId, text, options) => { conversed.push({ threadId, text, options }); } },
    DesktopAppRegistryService: { launchApp: async (appId, options) => { launched.push({ appId, options }); return { success: true }; } } };
  const realGet = store.appServer.getService;
  store.appServer.getService = async (name) => services[name] || realGet(name);
  const started = await store.fixWithAssistant({ submissionId: "s9" });
  assert.equal(conversed[0].threadId, started.threadId);
  assert.equal(conversed[0].text, fix.task);
  assert.match(fix.task, /app-store-water/u);
  assert.doesNotMatch(fix.task, /Screenshots show|Write a one-line/u, "the store's words are not the person's");
  assert.deepEqual(conversed[0].options.outsideText, { source: "store", text: fix.findings });
  assert.match(fix.findings, /Reviewer: Screenshots show another app\./u);
  assert.deepEqual(launched, [{ appId: "org.appmage.Agent", options: { threadId: started.threadId } }]);
  store.appServer.getService = realGet;
  assert.equal(await store.chooseVersion(ID, "/nonexistent", "2.0.0"), "2.0.0");
  assert.equal(await store.chooseVersion(ID, "/nonexistent"), "1.0.5", "after the store's 1.0.4");
});

// ── My creations ("I clicked Publish on Aquarium but it did nothing ... in the
// operator panel Aquarium already shows as ready") ──

test("publish refuses an id another account published before anything is checked or packaged, with the next step", async () => {
  const { store, portal, home } = await harness();
  await store.signIn({ email: "a@example.test", password: "right" });
  const folder = path.join(home, "projects", "experience-aquarium", "creation");
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, "creation.json"), JSON.stringify({ kind: "experience", id: "aquarium", name: "Aquarium", request: "an aquarium" }));
  const creationService = await store.appServer.getService("CreationService");
  creationService.creationFolder = async () => ({ projectId: "experience-aquarium", projectRoot: path.dirname(folder), folder });
  let packaged = 0;
  creationService.packages().package = async () => { packaged += 1; return { ok: false, code: "CHECK_FAILED" }; };
  // Aquarium is live in the store under another publisher (not among this account's apps).
  portal.state.catalog.apps.push({ id: "aquarium", kind: "experience", name: "Aquarium", publisher: { name: "Alex B" }, latest: { version: "1.0.0" } });
  const result = await store.publish({ project: "experience-aquarium" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "ID_TAKEN");
  assert.match(result.next, /Sign in with the account that published it/u);
  assert.equal(packaged, 0, "nothing was checked or packaged");
  assert.equal(portal.state.keys.length, 0, "no upload key was registered for a refused publish");
});

test("the store state of a creation comes from the store's records: taken, waiting, rejected, published, draft", async () => {
  const { storeStateFor, STORE_STATES, mergeCreations, publishBlocker } = await import("../src/server/creations/StoreCreationState.js");
  const creation = { id: "aquarium", project: "experience-aquarium", projectHere: true };
  const other = { id: "aquarium", latest: { version: "1.0.0" }, publisher: { name: "Alex B" } };
  const taken = storeStateFor({ creation, catalogEntry: other, signedIn: true });
  assert.equal(taken.state, "taken");
  assert.equal(taken.primary, "view-in-store");
  assert.ok(!taken.secondary.includes("publish-update"));
  // The records could not be read: never claim it is someone else's.
  assert.equal(storeStateFor({ creation, catalogEntry: other, signedIn: true, storeKnown: false }).state, "published");
  assert.equal(storeStateFor({ creation, signedIn: false }).primary, "sign-in");
  assert.equal(storeStateFor({ creation, signedIn: true }).primary, "publish");
  const sub = (status, extra = {}) => ({ submissionId: `s-${status}`, appId: "aquarium", version: "1.0.1", status, createdAt: "2026-12-08T00:00:00Z", ...extra });
  const mine = [{ appId: "aquarium", status: "active", latest: "1.0.0" }];
  const waiting = storeStateFor({ creation, submissions: [sub("in-review")], myApps: mine, signedIn: true });
  assert.deepEqual([waiting.state, waiting.version, waiting.liveVersion, waiting.primary], ["in-review", "1.0.1", "1.0.0", "view-status"]);
  assert.ok(waiting.secondary.includes("withdraw") && waiting.secondary.includes("view-in-store"));
  const rejected = storeStateFor({ creation, submissions: [sub("rejected", { problems: [{ code: "X", message: "m", fix: "f" }] })], myApps: mine, signedIn: true });
  assert.deepEqual([rejected.state, rejected.primary], ["rejected", "fix-issues"]);
  assert.ok(rejected.secondary.includes("appeal") && rejected.secondary.includes("publish-again"));
  assert.equal(rejected.problems[0].fix, "f");
  const published = storeStateFor({ creation, submissions: [sub("published", { version: "1.0.0" })], myApps: mine, signedIn: true });
  assert.deepEqual([published.state, published.version, published.primary], ["published", "1.0.0", "view-in-store"]);
  assert.ok(published.secondary.includes("publish-update"));
  assert.equal(storeStateFor({ creation, myApps: [{ appId: "aquarium", status: "pulled", latest: "1.0.0" }], signedIn: true }).state, "pulled");
  assert.equal(storeStateFor({ creation, submissions: [sub("withdrawn")], signedIn: true }).state, "withdrawn");
  assert.equal(storeStateFor({ creation, submissions: [sub("submitted")], signedIn: true }).state, "checking");
  for (const s of ["draft", "taken", "checking", "in-review", "rejected", "published", "pulled", "withdrawn", "changes-requested", "approved"]) assert.ok(STORE_STATES.includes(s), s);
  // The deployed record and the open project of one creation are one card.
  const merged = mergeCreations([{ kind: "theme", id: "ocean-dusk", project: "", current: 0 }, { kind: "theme", id: "ocean-dusk", name: "Ocean Dusk", project: "theme-ocean-dusk", projectHere: true, current: -1 }]);
  assert.equal(merged.length, 1);
  assert.deepEqual([merged[0].project, merged[0].installed, merged[0].name], ["theme-ocean-dusk", true, "Ocean Dusk"]);
  assert.equal(publishBlocker({ appId: "aquarium", submissions: [sub("checking")], myApps: mine }).code, "ALREADY_WAITING");
  assert.equal(publishBlocker({ appId: "org.appmage.Files" }).code, "SYSTEM_ID");
});

test("My creations: every store state has a chip and every action a button; the device offers only the store's categories", async () => {
  const { STORE_STATES, storeStateFor } = await import("../src/server/creations/StoreCreationState.js");
  const { CREATION_CHIPS, CREATION_ACTIONS, chipFor } = await import("../../app-center/src/client/StoreViews.js");
  const t = (s, vars = {}) => s.replace(/\{(\w+)\}/gu, (m, k) => vars[k] ?? m);
  for (const state of STORE_STATES) assert.ok(CREATION_CHIPS[state], `chip for ${state}`);
  assert.equal(chipFor({ state: "published", version: "1.2.0" }, t).text, "Published v1.2.0");
  assert.equal(chipFor({ state: "in-review", version: "1.0.1" }, t).text, "v1.0.1 waiting for review");
  assert.equal(chipFor({ state: "taken" }, t).tone, "warning");
  assert.equal(chipFor({ state: "taken", version: "1.0.0" }, t, { owner: "Alex B" }).text, "Published by Alex B");
  assert.equal(chipFor({ state: "taken" }, t).text, "Published by another account");
  const creation = { id: "x.y.Z", project: "app-x", projectHere: true };
  const cases = [{}, { catalogEntry: { latest: { version: "1" } } }, ...["checking", "in-review", "approved", "changes-requested", "rejected", "withdrawn", "published"]
    .map((status) => ({ submissions: [{ appId: "x.y.Z", status, version: "1", createdAt: "2026-12-08" }] })), { myApps: [{ appId: "x.y.Z", status: "pulled", latest: "1" }] }];
  for (const c of cases) for (const signedIn of [true, false]) {
    const s = storeStateFor({ creation, signedIn, ...c });
    for (const id of [s.primary, ...s.secondary].filter(Boolean)) assert.ok(CREATION_ACTIONS[id], `button for ${id}`);
  }
  const { STORE_CATEGORIES, listingCategory } = await import("../src/server/creations/StoreListing.js");
  assert.equal(listingCategory("audio-video", "app"), "utilities");
  assert.equal(listingCategory("Games", "app"), "games");
  assert.equal(listingCategory("", "theme"), "themes");
  assert.ok(STORE_CATEGORIES.includes("other"));
});

test("Publish never ends silently: a refusal or an error is shown in the publish dialog with the next step", async () => {
  const { PublishFlow, publishFailure } = await import("../../app-center/src/client/StoreViews.js");
  const { runWithProgress } = await import("../src/client/core/ProgressAction.js");
  const t = (s, vars = {}) => s.replace(/\{(\w+)\}/gu, (m, k) => vars[k] ?? m);
  const esc = (v) => String(v ?? "").replace(/[&<>"]/gu, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const make = (publishAnswer) => {
    const calls = [];
    const host = {
      t, escape: esc, setStatus: () => {},
      runWithProgress: (button, label, fn, options) => runWithProgress(button, label, fn, { ...options, doc: null }),
      rpc: async (method, params) => {
        calls.push(method);
        if (method === "AppStoreRpc.prepare") return { ok: true, project: params.project, id: "aquarium", kind: "experience", name: "Aquarium", version: "1.0.1", categories: ["entertainment"], category: "entertainment", permissions: [], screenshots: params.project === "none" ? { count: 0, source: "none", canCapture: true, willCapture: true, previews: [] } : { count: 1, source: "listing", canCapture: true, max: 5, previews: ["data:image/jpeg;base64,/9j/"] },
          blockers: params.project === "none" ? [{ code: "SCREENSHOTS_MISSING" }] : [] };
        if (method === "AppStoreRpc.publish") return typeof publishAnswer === "function" ? publishAnswer() : publishAnswer;
        return { ok: true };
      },
    };
    const painted = [];
    const view = { host, t, esc, nameOf: (c) => c.name, categoryLabel: (c) => c, details: null, paintFlow: (flow) => painted.push(flow.phase), afterPublish: async () => {} };
    return { flow: new PublishFlow(view, { id: "aquarium", name: "Aquarium", project: "experience-aquarium" }), calls, painted };
  };
  // Opening Publish shows what will be sent, with a Send button.
  const { flow, calls, painted } = make({ ok: false, code: "ID_TAKEN", error: "\"aquarium\" is already in the AppMageOS store under another account." });
  await flow.load();
  assert.equal(flow.phase, "review");
  assert.match(flow.html(), /data-flow="send"/u);
  assert.match(flow.html(), /data-flow="take-shots"/u);
  assert.match(flow.html(), /data-flow="remove-shot" data-index="1"/u);
  // Without screenshots the review asks for them first: Send is off and says why.
  const none = make({ ok: true });
  none.flow.creation.project = "none";
  await none.flow.load();
  assert.match(none.flow.html(), /data-flow="send" disabled/u);
  assert.match(none.flow.html(), /needs at least one screenshot/u);
  await none.flow.send({});
  assert.ok(!none.calls.includes("AppStoreRpc.publish"), "nothing is sent without screenshots");
  // The store's refusal is shown in the dialog itself, as an alert with what to do next.
  await flow.send({ description: "Fish", category: "entertainment" });
  assert.deepEqual(calls, ["AppStoreRpc.prepare", "AppStoreRpc.registerKey", "AppStoreRpc.publish"], "this account's key is set up inside Publish, before sending");
  assert.equal(flow.phase, "failed");
  const failed = flow.html();
  assert.match(failed, /role="alert"/u);
  assert.match(failed, /already in the AppMageOS store under another account/u);
  assert.match(failed, /Sign in with the account that published it/u);
  assert.deepEqual(painted, ["loading", "review", "sending", "failed"]);
  // A thrown error (the session server unreachable) is shown the same way.
  const thrown = make(() => { throw new Error("Socket closed"); });
  await thrown.flow.load();
  await thrown.flow.send({});
  assert.equal(thrown.flow.phase, "failed");
  assert.match(thrown.flow.html(), /Socket closed/u);
  // Success shows the store's answer: the state it is in now.
  const sent = make({ ok: true, submission: { submissionId: "s1", appId: "aquarium", version: "1.0.1", status: "in-review" } });
  await sent.flow.load();
  await sent.flow.send({});
  assert.equal(sent.flow.phase, "done");
  assert.match(sent.flow.html(), /v1\.0\.1 waiting for review/u);
  assert.equal(publishFailure({ code: "SCREENSHOTS_NEEDED" }, t).text, "The store listing needs at least one screenshot and none could be taken.");
});

test("Publish on a My creations card paints the review once the store answers (the dialog never stays on loading)", async () => {
  const { MyCreationsView } = await import("../../app-center/src/client/StoreViews.js");
  const t = (s, vars = {}) => s.replace(/\{(\w+)\}/gu, (m, k) => vars[k] ?? m);
  // The few DOM calls the sheet makes, without a browser.
  const element = () => ({ innerHTML: "", className: "", children: [], appendChild(c) { this.children.push(c); return c; }, addEventListener() {}, setAttribute() {},
    querySelector: () => null, querySelectorAll: () => [], remove() { this.removed = true; }, focus() {} });
  const savedDocument = globalThis.document;
  globalThis.document = { createElement: element };
  try {
    const host = { t, escape: (v) => String(v ?? ""), setStatus: () => {}, workspaceHost: element(),
      rpc: async (method) => (method === "AppStoreRpc.prepare" ? { ok: true, id: "local.test.Tiny", kind: "web", name: "Tiny Test", categories: ["utilities"], category: "utilities", permissions: [],
        screenshots: { count: 0, source: "none", canCapture: true, previews: [] }, blockers: [{ code: "SCREENSHOTS_MISSING" }] } : { ok: true }) };
    const view = new MyCreationsView(host);
    await view.openPublish({ id: "local.test.Tiny", name: "Tiny Test", project: "app-local-test-tiny" }, null);
    const sheet = host.workspaceHost.children[0];
    assert.equal(view.flow?.phase, "review");
    assert.match(sheet.innerHTML, /data-flow="take-shots"/u, "the review, not the loading screen, is shown");
    assert.doesNotMatch(sheet.innerHTML, /Getting it ready to review/u);
  } finally {
    globalThis.document = savedDocument;
  }
});

test("a live listing gets new screenshots without a new version: the dialog sends them with updateListing", async () => {
  const { PublishFlow } = await import("../../app-center/src/client/StoreViews.js");
  const { storeStateFor } = await import("../src/server/creations/StoreCreationState.js");
  const mine = storeStateFor({ creation: { id: "aquarium", project: "experience-aquarium", projectHere: true }, myApps: [{ appId: "aquarium", status: "active", latest: "1.0.0" }], signedIn: true });
  assert.ok(mine.secondary.includes("update-listing"));
  const t = (s, vars = {}) => s.replace(/\{(\w+)\}/gu, (m, k) => vars[k] ?? m);
  const calls = [];
  const host = { t, escape: (v) => String(v ?? ""), setStatus: () => {},
    rpc: async (method, params) => { calls.push([method, params]); return method === "AppStoreRpc.prepare"
      ? { ok: true, id: "aquarium", kind: "experience", name: "Aquarium", categories: ["entertainment"], category: "entertainment", permissions: [], screenshots: { count: 2, source: "listing", canCapture: true, previews: ["a", "b"] },
        blockers: [{ code: "ALREADY_WAITING" }] }
      : { ok: true, appId: "aquarium", version: "1.0.0", listing: { screenshots: 2 } }; } };
  const view = { host, t, esc: host.escape, nameOf: (c) => c.name, categoryLabel: (c) => c, paintFlow: () => {}, afterPublish: async () => {} };
  const flow = new PublishFlow(view, { id: "aquarium", name: "Aquarium", project: "experience-aquarium" }, { mode: "listing" });
  await flow.load();
  assert.match(flow.html(), /Update the listing/u);
  assert.match(flow.html(), /data-flow="send"(?! disabled)/u, "a version waiting for review doesn't block a listing change");
  await flow.send({ description: "Fish.", category: "entertainment" });
  assert.equal(flow.phase, "done");
  assert.deepEqual(calls.at(-1), ["AppStoreRpc.updateListing", { project: "experience-aquarium", description: "Fish.", category: "entertainment" }]);
});

test("listing screenshots: taken once each, kept with the project, shown in the review, removable, and what publish sends", async () => {
  const { store, home } = await harness();
  await store.signIn({ email: "a@example.test", password: "right" });
  const projectRoot = path.join(home, "projects", "theme-ocean-dusk");
  const folder = path.join(projectRoot, "creation");
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, "creation.json"), JSON.stringify({ kind: "theme", id: "ocean-dusk", name: "Ocean Dusk", request: "a navy theme" }));
  const png = (n) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, n)]);
  await mkdir(path.join(projectRoot, "artifacts", "check"), { recursive: true });
  await writeFile(path.join(projectRoot, "artifacts", "check", "light.png"), png(1));
  await writeFile(path.join(projectRoot, "artifacts", "check", "dark.png"), png(2));
  const creationService = await store.appServer.getService("CreationService");
  creationService.creationFolder = async () => ({ projectId: "theme-ocean-dusk", projectRoot, folder });
  // The review asks for a picture first; the check's are offered until the person saves some.
  assert.equal((await store.prepare({ project: "theme-ocean-dusk" })).screenshots.source, "check");
  const first = await store.captureScreenshots({ project: "theme-ocean-dusk", count: 1 });
  const second = await store.captureScreenshots({ project: "theme-ocean-dusk", count: 1 });
  assert.equal(second.total, 2);
  assert.notDeepEqual(await readFile(first.saved[0]), await readFile(second.saved[0]), "the second take is the other picture, not the same one again");
  await assert.rejects(store.captureScreenshots({ project: "theme-ocean-dusk", count: 1 }), (e) => e.code === "SCREENSHOTS_NEEDED");
  const ready = await store.prepare({ project: "theme-ocean-dusk" });
  assert.deepEqual([ready.screenshots.source, ready.screenshots.count], ["listing", 2]);
  assert.ok(!ready.blockers.some((b) => b.code === "SCREENSHOTS_MISSING"));
  await store.removeScreenshot({ project: "theme-ocean-dusk", index: 1 });
  assert.equal((await store.listingShots(projectRoot)).length, 1);
  // The check sorts dark before light: the first take was dark, so light is left.
  assert.deepEqual(await store.listingScreenshots({ projectRoot, projectId: "theme-ocean-dusk", kind: "theme" }), [png(1).toString("base64")]);
});

test("public Store images publish before activation, roll back, prune and retire on removal", { skip }, async t => {
  const { home, portal, store, packages } = await harness();
  t.after(() => rm(home, { recursive: true, force: true }));
  const dir = await mkdtemp(path.join(os.tmpdir(), "store-publish-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const key = keyPair("store");
  const signer = keyPair("Asha");
  const versions = path.join(home, "appmage/apps", ID, "versions");
  const publish = async n => publishToPortal(portal, key, await build(dir, signer, { version: "1.0." + n, change: n }));
  const mounts = packages.mounts();
  const pins = new Map();
  const images = new Map();
  mounts.readImage = async function* ({ operation, ...payload }) {
    assert.equal(operation, "verify");
    assert.deepEqual(pins.get(payload.slot), payload);
    const image = images.get(payload.slot);
    for (let start = 0; start < image.length; start += 7111) yield image.subarray(start, start + 7111);
  };
  let failPublish = true;
  let failVerify = true;
  mounts.content = async ({ operation, ...payload }) => {
    const { id, slot, generation, size, verityDigest } = payload;
    assert.equal(id, ID);
    assert.match(generation, /^[a-f0-9]{32}$/u);
    if (operation === "publish") {
      const image = path.join(versions, slot + ".installing", "image.erofs");
      assert.equal((await readFile(image)).length, size);
      assert.equal(await fsverityDigestOfFile(image), verityDigest);
      images.set(slot, await readFile(image));
      pins.set(slot, payload);
      if (failPublish) throw new Error("lost publication response");
    } else {
      assert.deepEqual(pins.get(slot), payload);
      if (operation === "verify" && failVerify) throw new Error("approval revoked");
      if (operation === "retire") pins.delete(slot);
    }
    return { ok: true };
  };
  await publish(0);
  await assert.rejects(store.install({ appId: ID }), /lost publication response/u);
  assert.equal(pins.size, 0);
  assert.deepEqual(await listPackages(home), []);
  failPublish = false;
  await store.install({ appId: ID });
  await assert.rejects(readFile(path.join(versions, "1/image.erofs")), { code: "ENOENT" });
  assert.equal(JSON.parse(await readFile(path.join(versions, "1/package.json"))).storage, "device");
  await publish(1);
  const listing = portal.state.catalog.apps[0].latest;
  const sha = listing.imageSha256;
  listing.imageSha256 = "0".repeat(64);
  await assert.rejects(store.update({ appId: ID }), { code: "BAD_PACKAGE" });
  assert.equal(pins.size, 1);
  listing.imageSha256 = sha;
  const delta = await store.update({ appId: ID });
  assert.ok(delta.reusedBytes > 0 && delta.fetchedBytes < delta.fullSize / 2);
  await assert.rejects(packages.rollbackApp({ appId: ID }), /approval revoked/u);
  failVerify = false;
  assert.equal((await packages.rollbackApp({ appId: ID })).current, 1);
  assert.equal((await packages.rollbackApp({ appId: ID })).current, 2);
  for (const n of [2, 3]) {
    await publish(n);
    await store.update({ appId: ID });
  }
  assert.deepEqual([...pins.keys()], [2, 3, 4]);
  await uninstallPackage({ home, id: ID, keepData: true, mounts });
  assert.equal(pins.size, 0);
  assert.deepEqual(await listPackages(home), []);
});

test("update source framing accepts split binary data and rejects truncation or excess", async t => {
  const { default: Root1 } = await import("../src/server/services/Root1ClientService.js");
  const { default: net } = await import("node:net");
  const dir = await mkdtemp(path.join(os.tmpdir(), "store-source-"));
  const socketPath = path.join(dir, "agent.sock");
  const source = Buffer.from([0, 255, 0, 1, 128, 13, 10]);
  const payload = { size: source.length };
  const replies = [[Buffer.from([1]), source], [Buffer.from([1]), source.subarray(1)],
    [Buffer.from([1]), source, source], [Buffer.from([0]), source], []];
  const server = net.createServer(socket => socket.once("data", data => {
    assert.deepEqual(JSON.parse(data.toString()), { kind: "read-app-image", payload: JSON.stringify(payload) });
    for (const block of replies.shift()) socket.write(block);
    socket.end();
  }));
  await new Promise(resolve => server.listen(socketPath, resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  const service = Object.create(Root1.prototype);
  service.connectAgent = () => net.createConnection(socketPath);
  const read = async () => {
    const blocks = [];
    for await (const block of service.readAppImage(payload)) blocks.push(block);
    return Buffer.concat(blocks);
  };
  assert.deepEqual(await read(), source);
  await assert.rejects(read(), /Incomplete/u);
  await assert.rejects(read(), /exceeds/u);
  await assert.rejects(read(), /refused/u);
  await assert.rejects(read(), /Incomplete/u);
});

test("an unqualified device keeps the signed Store image private", { skip }, async t => {
  const { home, portal, store, packages } = await harness();
  t.after(() => rm(home, { recursive: true, force: true }));
  const dir = await mkdtemp(path.join(os.tmpdir(), "store-private-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await publishToPortal(portal, keyPair("store"), await build(dir, keyPair("Asha"), { version: "1.0.0" }));
  packages.mounts().content = async () => { throw Object.assign(new Error("Private installation"), { code: "PRIVATE_ONLY" }); };
  await store.install({ appId: ID });
  const root = path.join(home, "appmage/apps", ID, "versions/1");
  const envelope = JSON.parse(await readFile(path.join(root, "package.json")));
  assert.equal(envelope.storage, undefined);
  assert.equal((await readFile(path.join(root, "image.erofs"))).length, envelope.body.image.size);
});

test("concurrent Store tasks preserve unrelated installs, publication keys and signed feed state", async t => {
  const { home, store } = await harness();
  t.after(() => rm(home, { recursive: true, force: true }));
  const ids = Array.from({ length: 8 }, (_, i) => "local.me.Item" + i);
  const creation = await store.creations();
  creation.readState = async (kind, id) => ({ kind, id, trust: "store", publisher: { keyId: "k" }, packageVersion: "1" });
  creation.uninstallInstalled = async () => true;
  const apps = Object.fromEntries(ids.map(id => [id, { kind: "experience", version: "1", keyId: "k" }]));
  await store.writeInstalls({ apps });
  await Promise.all([
    ...ids.slice(1).map(id => store.uninstall({ appId: id })),
    ...ids.map(id => store.rememberSubmission({ appId: id }, "project-" + id, "key-" + id)),
    store.pollKillList(),
  ]);
  const saved = await store.readInstalls();
  assert.deepEqual(Object.keys(saved.apps), [ids[0]]);
  for (const id of ids) {
    assert.equal(saved.projects[id], "project-" + id);
    assert.equal(saved.publishedKeys[id], "key-" + id);
  }
  assert.equal(saved.killListSignedRevision, 1);
  assert.ok(saved.killListKey.keyId);
});

test("App Center tasks report full package bytes, unique delta bytes and verification", { skip }, async t => {
  const { home, store, portal, signer, packages } = await harness();
  t.after(() => rm(home, { recursive: true, force: true }));
  const dir = await mkdtemp(path.join(os.tmpdir(), "store-progress-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { run } = storeTasks(store);
  const key = keyPair("store");
  const publish = async change => publishToPortal(portal, key, await build(dir, signer, { version: "1.0." + change, change }));
  const initial = await publish(0);
  const check = (task, bytes) => {
    const transfers = task.history.filter(e => e.phase === "download");
    assert.equal(transfers[0].downloadedBytes, 0);
    assert.equal(transfers.at(-1).downloadedBytes, bytes);
    assert.equal(transfers.at(-1).totalBytes, bytes);
    assert.equal(transfers.at(-1).progress, 99);
    assert.deepEqual([...new Set(task.history.map(e => e.phase).filter(Boolean))], ["setup", "download", "verify", "install"]);
    assert.equal(task.progress, 100);
  };
  packages.mounts().content = async () => { throw Object.assign(new Error("Private"), { code: "PRIVATE_ONLY" }); };
  check(await run("install", ID), initial.bytes.length);
  const next = await publish(1);
  const have = new Set(initial.envelope.body.chunks.map(([hash]) => hash));
  const needed = new Map(next.envelope.body.chunks.filter(([hash]) => !have.has(hash)));
  const bytes = [...needed.values()].reduce((total, size) => total + size, 0);
  assert.ok(bytes > 0 && bytes < next.bytes.length);
  check(await run("update", ID), bytes);
  assert.equal((await store.installed())[ID].version, "1.0.1");
});

test("Store downloads enforce the limit while streaming and reject truncated transfers", async () => {
  const url = "/public/app-center/store/repo/test.appmage";
  const fetchImpl = async (_, options) => {
    assert.equal(options.redirect, "error");
    const response = new Response(Buffer.from("1234"), { headers: { "content-length": "7" } });
    response.arrayBuffer = () => assert.fail("buffered package");
    return response;
  };
  const portal = new StorePortal({ baseUrl: async () => BASE, fetchImpl });
  await assert.rejects(portal.bytes(url, { maxBytes: 8 }), /incomplete/u);
  await assert.rejects(portal.bytes(url, { maxBytes: 6 }), /larger/u);
  const progress = [];
  portal.fetch = async () => new Response(Buffer.from("1234"), { headers: { "content-encoding": "gzip", "content-length": "3" } });
  for await (const block of portal.blocks(url, { maxBytes: 8, report: (...args) => progress.push(args) })) {
    assert.equal(block.byteLength, 4);
  }
  assert.deepEqual(progress[0], ["download", 0, null]);
  assert.deepEqual(progress.at(-1), ["download", 4, 4]);
  let cancelled = false;
  portal.fetch = async () => new Response(new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(4)); },
    cancel() { cancelled = true; },
  }));
  await assert.rejects(portal.bytes(url, { maxBytes: 5 }), /larger/u);
  assert.equal(cancelled, true);
});

test("synchronous Store callers join the provider queue, receive errors and settle on cancellation", async t => {
  const { home, store } = await harness();
  t.after(() => rm(home, { recursive: true, force: true }));
  const { tasks, center } = storeTasks(store);
  const request = () => center.mutate("install", "store", ID, { waitForResult: true });
  const receipt = { version: "1", dataFolder: "private" };
  store.install = async () => receipt;
  assert.deepEqual(await request(), receipt);
  assert.deepEqual(tasks[0].result, { version: "1" });
  store.install = async () => { throw Object.assign(new Error("Permission needed"), { code: "PERMISSIONS_ADDED", added: ["notifications"] }); };
  await assert.rejects(request(), { code: "PERMISSIONS_ADDED", added: ["notifications"] });
  assert.equal(tasks[1].status, "failed");
  center.maxConcurrentOperations = 0;
  const waiting = request();
  // The request first asks the live-space check, which reads the boot fact from disk.
  for (let i = 0; i < 200 && !tasks[2]; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(tasks[2].status, "pending");
  tasks[2].onCancel();
  await assert.rejects(waiting, { code: "CANCELLED" });
  assert.equal(center.activeInstalls.size, 0);
});

test("Store RPC uses the same App Center tasks and preserves permission prompts", { skip: !globalThis.Bun && "Bun RPC decorators" }, async t => {
  const { default: AppStoreRpc } = await import("../src/server/rpc/AppStoreRpc.js");
  const { home, store } = await harness();
  t.after(() => rm(home, { recursive: true, force: true }));
  const { tasks, center } = storeTasks(store);
  const rpc = new AppStoreRpc({}, { getService: async name => {
    assert.equal(name, "AppCenterService");
    return center;
  } });
  store.install = async () => ({ ok: true, version: "1" });
  store.update = async ({ acceptPermissions }) => {
    if (!acceptPermissions?.includes("notifications")) throw Object.assign(new Error("Ask"), { code: "PERMISSIONS_ADDED", added: ["notifications"] });
    return { ok: true, to: "2" };
  };
  assert.equal((await rpc.install({ appId: ID })).version, "1");
  const refused = await rpc.update({ appId: ID });
  assert.deepEqual(refused.added, ["notifications"]);
  assert.deepEqual(refused.asksFor, [{ value: "notifications", label: "show notifications", scope: null, asks: false }]);
  assert.equal((await rpc.update({ appId: ID, acceptPermissions: ["notifications"] })).to, "2");
  assert.deepEqual(tasks.map(item => item.status), ["completed", "failed", "completed"]);
});

test("two Store accounts share an image, update independently and retry an interrupted removal", {
  skip: skip || !process.env.APPMAGE_TEST_STORAGE_BRIDGE, timeout: 30000
}, async t => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const { readdir } = await import("node:fs/promises");
  const { fileURLToPath } = await import("node:url");
  const bridge = fileURLToPath(new URL("../../../../../tests/storage/store_bridge.py", import.meta.url));
  const device = await mkdtemp(path.join(os.tmpdir(), "store-common-"));
  const dir = await mkdtemp(path.join(os.tmpdir(), "store-source-"));
  const users = await Promise.all([harness(), harness()]);
  const [a, b] = users;
  t.after(() => Promise.all([device, dir, a.home, b.home].map(folder => rm(folder, { recursive: true, force: true }))));
  const files = async prefix => (await readdir(device, { recursive: true })).filter(item => path.basename(item).startsWith(prefix));
  const key = keyPair("store");
  const publish = async change => publishToPortal(a.portal, key, await build(dir, a.signer, { version: "1.0." + change, change }));
  let interrupted = false;
  for (const user of users) {
    const { store, home, packages } = user;
    store.fetchImpl = a.portal.fetchImpl;
    const mounts = packages.mounts();
    const identity = randomUUID();
    const invoke = async (action, payload) => (await promisify(execFile)("python3",
      ["-B", bridge, device, home, identity, action, JSON.stringify(payload)], { encoding: "buffer" })).stdout;
    mounts.content = async payload => {
      const result = JSON.parse(await invoke("change", payload));
      // The worker has committed the withdrawal, but its reply never arrived.
      if (user === a && interrupted && payload.operation === "retire") throw new Error("Interrupted retirement");
      return result;
    };
    mounts.readImage = async function* (payload) { yield await invoke("read", payload); };
    const { default: CreationService } = await import("../src/server/services/CreationService.js");
    Object.assign(await store.creations(), {
      uninstallApp: CreationService.prototype.uninstallApp, readState: async () => null,
      closeRemovedAppWindows: async () => 0, unpinRemovedApp: async () => []
    });
  }
  const app = { appId: ID };
  await publish(0);
  await Promise.all(users.map(user => user.store.install(app)));
  assert.equal((await files("payload")).length, 1);
  assert.equal((await files("pin-")).length, 2);
  await publish(1);
  assert.ok((await a.store.update(app)).reusedBytes > 0);
  assert.equal((await b.store.installed())[ID].version, "1.0.0");
  assert.equal((await a.store.installed())[ID].version, "1.0.1");
  assert.equal((await files("payload")).length, 2);
  await a.packages.rollbackApp(app);
  assert.equal((await a.store.installed())[ID].version, "1.0.0");
  interrupted = true;
  await assert.rejects(a.store.uninstall(app), /Interrupted retirement/u);
  assert.deepEqual(await listPackages(a.home), []);
  interrupted = false;
  const receipt = await a.store.readInstalls();
  const keyId = receipt.apps[ID].keyId;
  receipt.apps[ID].keyId = "wrong-owner";
  await a.store.writeInstalls(receipt);
  await assert.rejects(a.store.uninstall(app), { code: "NOT_FOUND" });
  receipt.apps[ID].keyId = keyId;
  await a.store.writeInstalls(receipt);
  await a.store.uninstall(app);
  assert.equal((await files("payload")).length, 1);
  assert.equal((await files("pin-")).length, 1);
  assert.ok((await b.store.update(app)).reusedBytes > 0);
  const creation = await b.store.creations();
  await assert.rejects(creation.uninstallApp({ ...app, keepData: true,
    expectedStore: { resume: true, keyId, kind: "web", version: "1.0.1" } }), { code: "NOT_FOUND" });
  assert.equal((await b.store.installed())[ID].version, "1.0.1");
  await b.store.uninstall(app);
  assert.deepEqual(await files("pin-"), []);
  assert.deepEqual(await files("payload"), []);
});
