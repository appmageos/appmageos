// Apps update by themselves, at a good moment, and never past a question that is the person's (unified-app-center.md §17).
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { tmpdir } from "node:os";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { AutomaticUpdates, READY, asks, waits } from "../src/server/services/app-center/AutomaticUpdates.js";
import { addedPermissions } from "../src/server/services/app-center/FlatpakPermissions.js";
import { WineSource, installerSource } from "../src/server/services/app-center/WineSource.js";
import { CliSource } from "../src/server/services/app-center/CliSource.js";
import { FlatpakSource } from "../src/server/services/app-center/FlatpakSource.js";
import { StoreSource } from "../src/server/services/app-center/StoreSource.js";
import { AndroidSource } from "../src/server/services/app-center/AndroidSource.js";
import { OciSource } from "../src/server/services/app-center/OciSource.js";

const HOUR = 3_600_000;
const quiet = { info() {}, warn() {}, debug() {}, error() {} };

function build({ updates = [{ provider: "cli", id: "tool", name: "Tool", version: "2.0.0" }], answers = {}, fail = {}, media = "installed" } = {}) {
  const it = { settings: { automatic: true, manual: {} }, connectivity: "online", metering: "available", power: {}, updated: [], told: [], state: {}, clock: 1_000 * HOUR, updates };
  const services = {
    OSConfigurationService: { getSettings: async () => it.settings, updateSettingsStrict: async (_group, change) => { it.settings = await change(structuredClone(it.settings)); } },
    PlatformCapabilityService: { getConnectivity: async () => ({ state: it.connectivity, reason: it.connectivity }), getState: async () => ({ operational: { "network.metering": { state: it.metering } } }) },
    SystemMetricsService: { getPowerState: () => it.power },
    OSNotificationService: { text: async () => (key, values = {}) => key.replace("{apps}", values.apps), addNotification: async notice => { it.told.push(notice); } }
  };
  const center = {
    log: quiet, activeInstalls: new Map(),
    appServer: { io: { emit() {} }, getService: async name => services[name] },
    providers: { get: () => ({ automatic: async app => { if (answers[app.id] instanceof Error) throw answers[app.id]; return answers[app.id] || READY; } }) },
    listUpdates: async () => ({ apps: it.updates, unchecked: [] }),
    update: async (provider, id, options) => { it.updated.push([provider, id, options]); await it.onUpdate?.(id); if (fail[id]) throw fail[id]; it.updates = it.updates.filter(app => app.id !== id); },
    readState: async () => structuredClone(it.state), writeState: async next => { Object.assign(it.state, structuredClone(next)); }
  };
  it.center = center;
  it.auto = new AutomaticUpdates(center, { now: () => it.clock, media: async () => media });
  it.auto.schedule = () => {};
  return it;
}

test("on by default: an app is updated by the same task as the button's", async () => {
  const it = build();
  it.settings = {};
  assert.deepEqual(await it.auto.look(), { waiting: false });
  assert.deepEqual(it.updated, [["cli", "tool", { automatic: true, waitForResult: true }]]);
  assert.deepEqual((await it.auto.state()).apps, []);
});

for (const [name, change, reason] of [
  ["offline", it => { it.connectivity = "unavailable"; }, "offline"],
  ["on a metered connection", it => { it.metering = "degraded"; }, "metered"],
  ["on a low battery", it => { it.power = { battery: { available: true, charging: false, percentage: 30 }, externalPower: { online: false } }; }, "battery"],
  ["while another app is changed", it => { it.center.activeInstalls.set("cli:x", {}); }, "busy"]
]) test(`nothing starts ${name}, and the reason can be read`, async () => {
  const it = build();
  change(it);
  assert.deepEqual(await it.auto.look(), { waiting: true });
  assert.deepEqual(it.updated, []);
  assert.equal((await it.auto.state()).waitingFor, reason);
});

test("while the look goes on, it no longer says what it waited for", async () => {
  const it = build();
  it.connectivity = "unavailable";
  await it.auto.look();
  it.connectivity = "online";
  it.onUpdate = async () => { it.seen = (await it.auto.state()).waitingFor; };
  await it.auto.look();
  assert.equal(it.seen, null);
});

test("a charging or full battery holds nothing back, and a live session never updates", async () => {
  const charging = build();
  charging.power = { battery: { available: true, charging: true, percentage: 5 }, externalPower: { online: true } };
  await charging.auto.look();
  assert.equal(charging.updated.length, 1);
  const live = build({ media: "live" });
  await live.auto.look();
  assert.deepEqual(live.updated, []);
});

test("off for all, and off for one app", async () => {
  const it = build({ updates: [{ provider: "cli", id: "a", version: "2" }, { provider: "cli", id: "b", version: "2" }] });
  await it.auto.set({ enabled: false });
  await it.auto.look();
  assert.deepEqual(it.updated, []);
  await it.auto.set({ enabled: true });
  assert.deepEqual((await it.auto.set({ enabled: false, provider: "cli", appId: "a" })).off, [{ provider: "cli", appId: "a" }]);
  await it.auto.look();
  assert.deepEqual(it.updated.map(([, id]) => id), ["b"]);
  assert.deepEqual((await it.auto.set({ enabled: true, provider: "cli", appId: "a" })).off, []);
  await assert.rejects(it.auto.set({ enabled: false, provider: "cli" }), /neither/);
});

test("the switch and the connection count again before each app", async () => {
  const it = build({ updates: [{ provider: "cli", id: "a", version: "2" }, { provider: "cli", id: "b", version: "2" }] });
  it.onUpdate = () => { it.metering = "degraded"; };
  assert.deepEqual(await it.auto.look(), { waiting: true });
  assert.deepEqual(it.updated.map(([, id]) => id), ["a"]);
  const { apps, waitingFor } = await it.auto.state();
  assert.deepEqual([waitingFor, apps[0].appId, apps[0].state, apps[0].reason], ["metered", "b", "waiting", "metered"]);
});

test("a question is never answered for the person, and is told once", async () => {
  const it = build({ updates: [{ provider: "flatpak", id: "a", name: "Paint", version: "2" }, { provider: "store", id: "b", name: "Notes", latestVersion: "3", version: "1" }, { provider: "cli", id: "c", version: "2" }],
    answers: { a: asks("permissions", ["filesystems: home"]) }, fail: { b: Object.assign(new Error("more"), { code: "PERMISSIONS_ADDED", added: ["contacts"] }) } });
  await it.auto.look();
  assert.deepEqual(it.updated.map(([, id]) => id), ["b", "c"], "the others go on");
  assert.ok(it.updated.every(([, , options]) => !("acceptPermissions" in options)));
  const { apps } = await it.auto.state();
  assert.deepEqual(apps.map(app => [app.appId, app.state, app.reason, app.details]), [["a", "asks", "permissions", ["filesystems: home"]], ["b", "asks", "permissions", ["contacts"]]]);
  assert.equal(it.told.length, 1);
  assert.match(it.told[0].text, /^Paint, Notes:/);
  it.clock += 30 * HOUR;
  await it.auto.look();
  assert.equal(it.told.length, 1);
  assert.equal(it.updated.length, 2, "an update that asks isn't tried again");
});

test("a question is looked at again: the same version can stop asking, and a new question is told", async () => {
  const answers = { tool: asks("permissions", ["a"]) }, it = build({ answers });
  await it.auto.look();
  answers.tool = asks("permissions", ["a", "b"]);
  it.clock += 30 * HOUR;
  await it.auto.look();
  assert.equal(it.told.length, 2);
  answers.tool = READY;
  await it.auto.look();
  assert.equal(it.updated.length, 1);
});

test("a failed update is tried again after a day or for a newer version", async () => {
  const it = build({ fail: { tool: new Error("broken") } });
  await it.auto.look();
  assert.equal((await it.auto.state()).apps[0].state, "failed");
  it.clock += 6 * HOUR; await it.auto.look();
  assert.equal(it.updated.length, 1);
  it.updates[0].version = "2.0.1"; await it.auto.look();
  assert.equal(it.updated.length, 2);
  it.clock += 25 * HOUR; await it.auto.look();
  assert.equal(it.updated.length, 3);
});

test("losing the connection in the middle is not a failure of the app", async () => {
  const it = build({ fail: { tool: new Error("socket hang up") } });
  it.onUpdate = () => { it.connectivity = "unavailable"; };
  assert.deepEqual(await it.auto.look(), { waiting: true });
  assert.deepEqual((({ state, reason }) => [state, reason])((await it.auto.state()).apps[0]), ["waiting", "offline"]);
});

test("an app in use waits and is looked at again soon", async () => {
  const it = build({ answers: { tool: waits("in-use") } });
  assert.deepEqual(await it.auto.look(), { waiting: true });
  assert.deepEqual(it.updated, []);
});

test("a source that says nothing about automatic updates asks", async () => {
  const it = build();
  it.center.providers.get = () => ({});
  await it.auto.look();
  assert.deepEqual(it.updated, []);
  assert.equal((await it.auto.state()).apps[0].reason, "review");
});

// What each source answers.
const source = (Source, { windows = [], run = async () => ({ stdout: "" }), state = {} } = {}) => {
  const center = { log: quiet, userEnv: {}, run, readState: async () => state, appServer: { getService: async () => ({ listWindows: async () => { if (windows instanceof Error) throw windows; return windows; } }) } };
  return new Source(center);
};

test("a command-line tool waits until its version is a day old", async () => {
  const cli = source(CliSource), age = hours => ({ id: "x", publishedAt: new Date(Date.now() - hours * HOUR).toISOString() });
  assert.deepEqual(await cli.automatic(age(25)), READY);
  assert.deepEqual(await cli.automatic(age(23)), waits("too-new"));
});

test("without a date in the catalog, the age of a command-line tool is that of its file at the registry", async t => {
  const integrity = `sha512-${"A".repeat(86)}==`, tool = { id: "x", package: "x", version: "2.0.0", integrity }, asked = [];
  const answer = async ({ hours, status = 200, tarball = "https://registry.npmjs.org/x/-/x-2.0.0.tgz", known = integrity }) => {
    asked.length = 0;
    const mock = t.mock.method(globalThis, "fetch", async (url, { method = "GET" } = {}) => {
      asked.push(`${method} ${url}`);
      if (method === "GET") return Response.json({ name: "x", version: "2.0.0", dist: { integrity: known, tarball } });
      return new Response(null, { status, headers: hours === undefined ? {} : { "last-modified": new Date(Date.now() - hours * HOUR).toUTCString() } });
    });
    try { return await source(CliSource).automatic(tool); } finally { mock.mock.restore(); }
  };
  assert.deepEqual(await answer({ hours: 25 }), READY);
  assert.deepEqual(asked, ["GET https://registry.npmjs.org/x/2.0.0", "HEAD https://registry.npmjs.org/x/-/x-2.0.0.tgz"]);
  assert.deepEqual(await answer({ hours: 23 }), waits("too-new"));
  assert.deepEqual(await answer({}), waits("too-new"), "the registry tells no date");
  assert.deepEqual(await answer({ hours: 25, status: 404 }), waits("too-new"));
  assert.deepEqual(await answer({ hours: 25, known: `sha512-${"B".repeat(86)}==` }), waits("too-new"), "another file than the approved one");
  assert.deepEqual(await answer({ hours: 25, tarball: "https://elsewhere.example/x.tgz" }), waits("too-new"));
  assert.equal(asked.length, 1, "nothing is asked elsewhere");
});

test("Android asks, because it can't go back", async () => assert.deepEqual(await source(AndroidSource).automatic({ id: "x" }), asks("no-way-back")));

test("a Windows installer from another address asks", async () => {
  const url = "https://github.com/PuTTY/putty/releases/download/2/x.msi";
  assert.equal(installerSource(url), "github.com/putty/putty");
  const wine = source(WineSource);
  const answer = async (mine, open = false) => { wine.installed = async () => [{ id: "putty", ...mine }]; wine.windowOpen = async () => open; return wine.automatic({ id: "putty", url }); };
  assert.deepEqual(await answer({ installerSource: "github.com/putty/putty" }), READY);
  assert.deepEqual(await answer({ installerSource: "github.com/putty/putty" }, true), waits("in-use"));
  assert.deepEqual(await answer({ installerSource: "github.com/else/putty" }), asks("publisher"));
  assert.deepEqual(await answer({}), asks("publisher"), "installed before the address was kept");
});

test("an older Windows version in the feed is not an update", () => {
  const wine = source(WineSource);
  const newer = (a, b) => wine.newer({ version: a }, { version: b });
  assert.equal(newer("26.02", "24.09"), true);
  assert.equal(newer("0.9.0", "0.10.0"), false);
  assert.equal(newer("1.0", "1.0.0.0"), false);
});

test("open windows, or not knowing them, hold a Store app back", async () => {
  const app = { id: "local.me.Notes", kind: "app" };
  const run = async () => ({ stdout: "inactive\n" });
  assert.deepEqual(await source(StoreSource, { run }).automatic(app), READY);
  assert.deepEqual(await source(StoreSource, { run: async () => ({ stdout: "active\n" }) }).automatic(app), waits("in-use"));
  assert.deepEqual(await source(StoreSource, { run, windows: [{ appId: "local.me.notes" }] }).automatic(app), waits("in-use"));
  assert.deepEqual(await source(StoreSource, { run, windows: new Error("no compositor") }).automatic(app), waits("in-use"));
});

test("a container asks when it keeps data, has another image name or wants more", async t => {
  const home = await mkdtemp(path.join(tmpdir(), "automatic-oci-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const digest = `@sha256:${"a".repeat(64)}`, image = "docker.io/library/web:1.29";
  const answer = async (next, { mine = {}, running = false } = {}) => {
    const oci = source(OciSource);
    oci.userEnv.HOME = home;
    oci.approvedContainers = async () => ({ repository: {}, containers: [{ id: "web", image: `docker.io/library/web${digest}`, ...next }] });
    oci.inspectOciContainer = async () => ({ running });
    await mkdir(path.dirname(oci.ociQuadletPath("web")), { recursive: true });
    await writeFile(oci.ociQuadletPath("web"), oci.renderOciQuadlet(oci.validateOciCatalogRecord({ id: "web", name: "Web", image, ...mine })));
    return oci.automatic({ id: "web" });
  };
  const volumes = [{ name: "data", target: "/data" }], ports = [{ containerPort: 80 }];
  assert.deepEqual(await answer({}), READY);
  assert.deepEqual(await answer({ capabilities: ["CHOWN"], ports }, { mine: { capabilities: ["CHOWN"], ports } }), READY);
  assert.deepEqual(await answer({}, { running: true }), waits("in-use"));
  assert.deepEqual(await answer({ image: `docker.io/else/web${digest}` }), asks("name"));
  assert.deepEqual(await answer({ volumes }), asks("keeps-data"));
  assert.deepEqual(await answer({}, { mine: { volumes } }), asks("keeps-data"));
  assert.deepEqual(await answer({ capabilities: ["CHOWN"], ports }), asks("permissions", ["CHOWN", "80/tcp"]));
});

const METADATA = `[Application]
name=org.example.Paint
runtime=org.gnome.Platform/x86_64/48

[Context]
shared=ipc;
sockets=wayland;
filesystems=xdg-pictures:ro;!host;

[Session Bus Policy]
org.freedesktop.Notifications=talk
`;

test("every addition to a Flatpak's permissions is found, and nothing else", () => {
  const added = change => addedPermissions(METADATA, change(METADATA));
  assert.deepEqual(added(text => text), []);
  assert.deepEqual(added(text => text.replace("/48", "/49").replace("shared=ipc;\n", "")), [], "a newer runtime or fewer permissions");
  assert.deepEqual(added(text => text.replace("ipc;", "ipc;network;")), ["shared: network"]);
  assert.deepEqual(added(text => text.replace("xdg-pictures:ro", "xdg-pictures")), ["filesystems: xdg-pictures"]);
  assert.deepEqual(added(text => text.replace("!host;", "")), ["filesystems: host"]);
  assert.deepEqual(added(text => text.replace("=talk", "=own")), ["org.freedesktop.Notifications: own"]);
  assert.deepEqual(added(text => `${text}org.freedesktop.Flatpak=talk\n`), ["org.freedesktop.Flatpak: talk"]);
  assert.deepEqual(added(text => `${text}\n[Policy New Thing]\nkey=value;\n`), ["key: value"], "a kind of permission that isn't known");
  assert.deepEqual(addedPermissions(METADATA, ""), ["unreadable"]);
});

test("an addition can't hide in the way the file is written", () => {
  const added = (before, next) => addedPermissions(METADATA + before, METADATA + next);
  // Flatpak ignores spaces before a line.
  assert.deepEqual(added("", "\n[Environment]\nA=1\n  [Context]\n  devices=all;\n"), ["devices: all"]);
  assert.deepEqual(added("\n[USB Devices]\nhidden-devices=0fd9:0063;\n", "\n[USB Devices]\n"), ["hidden-devices: 0fd9:0063"]);
  assert.deepEqual(added("", "\n[USB Devices]\nhidden-devices=0fd9:0063;\n"), []);
  assert.deepEqual(added("\n[Session Bus Policy]\norg.x.*=talk\norg.x.Secret=none\n", "\n[Session Bus Policy]\norg.x.*=talk\n"), ["org.x.Secret: talk"]);
  assert.deepEqual(added("\n[Session Bus Policy]\norg.x.*=talk\norg.x=see\n", "\n[Session Bus Policy]\norg.x.*=talk\n"), ["org.x: talk"], "org.x.* is also org.x");
  assert.deepEqual(added("\n[Session Bus Policy]\norg.x.*=talk\norg.xy=see\n", "\n[Session Bus Policy]\norg.x.*=talk\n"), [], "but not org.xy");
});

test("a permission on a condition is compared with its condition and its place in the list", () => {
  const added = (before, next) => addedPermissions(METADATA.replace("wayland;", before), METADATA.replace("wayland;", next));
  const limited = "x11;if:x11:!has-wayland;";
  assert.deepEqual(added(limited, limited), []);
  assert.deepEqual(added(limited, "x11;"), ["sockets: x11"], "the condition is gone");
  assert.deepEqual(added(limited, "if:x11:!has-wayland;x11;"), ["sockets: x11"], "x11 after its condition is without it");
  assert.deepEqual(added(limited, "x11;if:x11:true;"), ["sockets: x11"]);
  assert.deepEqual(added("x11;fallback-x11;", "x11;"), ["sockets: x11"]);
  assert.deepEqual(added("!x11;", "!x11;x11;"), ["sockets: x11"]);
  assert.deepEqual(added("x11;wayland;", "wayland;x11;"), [], "the order of different permissions says nothing");
});

test("a Flatpak is updated to exactly the version whose permissions were compared", async () => {
  const commit = "c".repeat(64), id = "org.example.Paint", ref = `app/${id}/x86_64/beta`;
  const flatpak = ({ next = METADATA, info = "", running = "", list = `${id}\t${id}/x86_64/beta\tflathub\n` } = {}) => {
    const calls = [];
    const made = source(FlatpakSource, { run: async (_command, args) => {
      calls.push(args.join(" "));
      if (args[0] === "list") return { stdout: list };
      if (args[0] !== "ps") assert.equal(args.at(-1), ref, "always the installed branch");
      if (args[0] === "ps") return { stdout: running };
      if (args[0] === "info") return { stdout: METADATA };
      return { stdout: args.includes("--show-commit") ? `${commit}\n` : args.includes("--show-metadata") ? next : info };
    } });
    return Object.assign(made, { calls });
  };
  assert.deepEqual(await flatpak().automatic({ id }), { ready: true, options: { commit, ref } });
  assert.deepEqual(await flatpak({ running: `${id}\n` }).automatic({ id }), waits("in-use"));
  assert.deepEqual(await flatpak({ next: METADATA.replace("ipc;", "ipc;network;") }).automatic({ id }), asks("permissions", ["shared: network"]));
  assert.deepEqual(await flatpak({ info: "  End-of-life-rebase: org.example.New\n" }).automatic({ id }), asks("name"));
  await assert.rejects(flatpak().run("update", id, { automatic: true }), /names the version/);
  await assert.rejects(flatpak().run("update", null, { automatic: true, commit, ref }), /names the version/);
  await assert.rejects(flatpak().run("update", id, { automatic: true, commit, ref: "app/org.example.Other/x86_64/stable" }), /names the version/);
  assert.deepEqual(await flatpak({ list: `${id}\t${id}/x86_64/beta\tflathub\n${id}\t${id}/x86_64/stable\tflathub\n` }).automatic({ id }), asks("unknown"), "two branches");
});

test("the version a task installs is checked again, not only the one that was looked at", async () => {
  // The catalog changed while the update waited its turn.
  const failing = async run => { try { await run(); return null; } catch (error) { return error.answer; } };
  const task = made => { made.task = async (_operation, _id, execute) => execute({ id: "1", metadata: {} }, { updateTask() {} }); return made; };
  const cli = task(source(CliSource, { state: { boxTools: { x: { id: "x", version: "1.0.0", package: "x", command: "x", generation: "g" } } } }));
  cli.resolveCliRecord = async () => ({ id: "x", name: "X", version: "2.0.0", package: "x", command: "x", publishedAt: new Date().toISOString() });
  cli.runCliInstall = async () => assert.fail("installed a version that is minutes old");
  assert.deepEqual(await failing(() => cli.run("update", "x", { automatic: true })), waits("too-new"));
  const wine = task(source(WineSource, { state: { windowsApps: { p: { id: "p", boxId: "b", installerSource: "good.example" } } } }));
  wine.target = async () => ({ target: { id: "b" }, profile: "wine", boxes: { withCapacity: run => run() } });
  wine.installer = async () => ({ app: { id: "p", url: "https://other.example/p.msi" } });
  assert.deepEqual(await failing(() => wine.run("update", "p", { automatic: true })), asks("publisher"));
});

test("the general settings command can't switch automatic updates", async () => {
  const { groups } = JSON.parse(await readFile(new URL("../src/server/helpers/os-config/settings-schema.json", import.meta.url), "utf8"));
  assert.deepEqual(groups["app-updates"].settings, {});
  assert.match(groups["app-updates"].internal.automatic, /setAutomaticUpdates/);
});
