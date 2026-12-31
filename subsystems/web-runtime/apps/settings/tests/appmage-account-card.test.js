// Settings › Online Accounts › AppMage account (account model 2026-12-07): with several AppMage
// logins on a joined computer, the login from the computer's own account says "This computer's
// account" and offers Leave the account; a login from another account says "Personal only" and
// offers no machine action (no join, no leave). Actions name the login they act on.
import test from "node:test";
import assert from "node:assert/strict";
import { ownGlobals } from "./helpers/own-globals.js";

ownGlobals({ window: undefined, document: { createElement: () => { let text = ""; return { set textContent(v) { text = String(v); }, get innerHTML() { return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); } }; } } });

const { default: AppMageAccountCard } = await import("../src/client/components/panels/AppMageAccountCard.js");

function render(status) {
  const calls = [];
  const panel = { log: { warn() {} }, t: (s, r) => String(s).replace(/\{(\w+)\}/g, (_, k) => r?.[k] ?? ""), shell: { elevationToken: "ELEV-UNLOCK", rpc: async (m, p) => { calls.push([m, p]); return { ok: true }; } } }; // Settings unlocked
  const card = new AppMageAccountCard(panel);
  const buttons = [];
  card.host = { innerHTML: "", isConnected: false, querySelector: () => null, querySelectorAll: () => buttons };
  card.status = status;
  card.paint();
  return { card, html: card.host.innerHTML, calls };
}

/** The markup of one login's row (rows start with data-testid="appmage-login"). */
const rowOf = (html, email) => html.split('data-testid="appmage-login"').slice(1).find((part) => part.includes(email)) || "";

const JOINED = {
  ok: true, signedIn: true, joined: true, machineId: "m9",
  plan: { name: "Pro", machines: { used: 2, max: 25 } },
  logins: [
    { loginId: "aaaaaaaaaaaaaaaa", email: "alex@example.com", relation: "machine", active: true, canJoin: false, canRelease: true },
    { loginId: "bbbbbbbbbbbbbbbb", email: "arun@other.example", relation: "personal", active: false, canJoin: false, canRelease: false },
  ],
};

test("a joined computer: this computer's account vs personal only", () => {
  const { html } = render(JOINED);
  const own = rowOf(html, "alex@example.com");
  const other = rowOf(html, "arun@other.example");
  assert.match(own, /This computer's account/);
  assert.match(own, /data-act="release" data-login="aaaaaaaaaaaaaaaa"/);
  assert.doesNotMatch(own, /Personal only/);
  assert.match(other, /Personal only/);
  assert.match(other, /billed to its account\. It never joins or changes this computer/);
  assert.doesNotMatch(other, /data-act="release"/, "another account's login can't make the computer leave");
  assert.doesNotMatch(other, /data-act="join"/, "nor join it");
  assert.match(other, /data-act="use" data-login="bbbbbbbbbbbbbbbb"/);
  assert.doesNotMatch(html, /id="appmage-join"/, "a joined computer offers no join");
  // One AppMage account per local login: no second login is offered.
  assert.doesNotMatch(html, /Add another AppMage login|data-act="signin"/);
});

test("a computer in no account: every login may join it; nothing to leave", () => {
  const { html } = render({ ok: true, signedIn: true, joined: false, logins: [{ loginId: "aaaaaaaaaaaaaaaa", email: "merlyne@example.com", relation: "unjoined", active: true, canJoin: true, canRelease: false }] });
  assert.match(html, /data-act="join" data-login="aaaaaaaaaaaaaaaa"/);
  assert.doesNotMatch(html, /data-act="release"/);
  assert.doesNotMatch(html, /Personal only|This computer(?:'|&#39;)s account/);
  assert.match(html, /id="appmage-join"/);
});

test("actions go to the login they belong to", async () => {
  const { card, calls } = render(JOINED);
  card.refresh = async () => {};
  card.host.querySelector = () => null;
  await card.act("use", "bbbbbbbbbbbbbbbb");
  await card.act("signout", "bbbbbbbbbbbbbbbb");
  card.panel.shell.destructiveDialog = async () => true;
  await card.act("release", "aaaaaaaaaaaaaaaa");
  await card.act("link", "aaaaaaaaaaaaaaaa");
  assert.deepEqual(calls.filter(([m]) => m !== "AppMageAccountRpc.status"), [
    ["AppMageAccountRpc.useLogin", { loginId: "bbbbbbbbbbbbbbbb" }],
    ["AppMageAccountRpc.signOut", { loginId: "bbbbbbbbbbbbbbbb" }],
    ["AppMageAccountRpc.releaseMachine", { loginId: "aaaaaaaaaaaaaaaa" }],
    ["AppMageAccountRpc.openSignInMethods", {}],
  ]);
});

// Remote access (rule, 2026-12-07): the person whose sign-in joined this computer, and the
// account admin, may remote-login to it as the OS user who signed in. The card shows who, as which
// user and why, and turns each off (or on again).
test("remote access lists who may remote-login and why; Turn off asks the portal", async () => {
  const status = { ...JOINED, remoteAccess: { available: true, logins: [
    { id: "joined", osUser: "merlyne", reason: "joined", enabled: true, mine: true, canChange: true },
    { id: "account-admin", osUser: "merlyne", reason: "account-admin", enabled: false, mine: false, canChange: true },
  ] } };
  const { card, html, calls } = render(status);
  const section = html.split('data-testid="appmage-remote-access"')[1] || "";
  assert.match(section, /Remote access/);
  const own = section.split('data-testid="appmage-remote-login"').find((p) => p.includes('data-remote="joined"')) || "";
  const admin = section.split('data-testid="appmage-remote-login"').find((p) => p.includes('data-remote="account-admin"')) || "";
  assert.match(own, /You<\/strong> · as merlyne/);
  assert.match(own, /joined this computer/);
  assert.match(own, /data-act="remote-off" data-remote="joined"/);
  assert.match(admin, /Account admin/);
  assert.match(admin, /account admin · off/);
  assert.match(admin, /data-act="remote-on" data-remote="account-admin"/);
  card.refresh = async () => {};
  card.host.querySelector = () => null;
  await card.act("remote-off", null, "joined");
  await card.act("remote-on", null, "account-admin");
  assert.deepEqual(calls.filter(([m]) => m !== "AppMageAccountRpc.status"), [
    ["AppMageAccountRpc.setRemoteLogin", { id: "joined", enabled: false }],
    ["AppMageAccountRpc.setRemoteLogin", { id: "account-admin", enabled: true }],
  ]);
});

test("no remote access section when the computer isn't joined or the portal didn't say", () => {
  assert.doesNotMatch(render(JOINED).html, /appmage-remote-access/);
  assert.doesNotMatch(render({ ...JOINED, joined: false, remoteAccess: { available: true, logins: [{ id: "joined", osUser: "x", reason: "joined", enabled: true }] } }).html, /appmage-remote-access/);
});

// The portal's newer entries (OSPortal 19738d42): a member the admin gave access ('granted', id
// member:<id>), and entries with no OS user yet (pending: they allow nothing until a user signs in
// here, or the owner/admin picks one).
const remoteSection = (logins, extra = {}) => {
  const r = render({ ...JOINED, remoteAccess: { available: true, logins, ...extra } });
  const section = r.html.split('data-testid="appmage-remote-access"')[1] || "";
  const row = (id) => section.split('data-testid="appmage-remote-login"').find((p) => p.includes(`data-remote="${id}"`)) || "";
  return { ...r, section, row };
};

test("a member given access reads as that member, given access by the admin, never as Account admin", () => {
  const { row } = remoteSection([
    { id: "member:u7", portalUserId: "u7", reason: "granted", osUser: "arun", enabled: true, mine: false, canChange: true, email: "arun@example.com" },
    { id: "member:u8", portalUserId: "u8", reason: "granted", osUser: "devi", enabled: true, mine: false, canChange: true },
    { id: "member:u9", portalUserId: "u9", reason: "granted", from: "joining-key", osUser: "me", enabled: true, mine: true, canChange: true },
  ]);
  assert.match(row("member:u7"), /<strong>arun@example\.com<\/strong> · as arun/);
  assert.match(row("member:u7"), /given access by the admin/);
  assert.match(row("member:u8"), /<strong>A member<\/strong>/, "no name from the portal: a plain member");
  assert.match(row("member:u9"), /<strong>You<\/strong>/);
  assert.match(row("member:u9"), /given access with the joining key/);
  for (const id of ["member:u7", "member:u8", "member:u9"]) {
    assert.doesNotMatch(row(id), /Account admin|account admin/, `${id} is not the account admin`);
    assert.match(row(id), new RegExp(`data-act="remote-off" data-remote="${id}"`));
  }
});

test("a pending entry says it is waiting for a user to sign in here, not an empty 'as'", () => {
  const { row } = remoteSection([
    { id: "joined", reason: "joined", osUser: null, pending: true, enabled: true, mine: true, canChange: true },
    { id: "account-admin", reason: "account-admin", osUser: null, pending: true, enabled: true, canChange: true },
  ]);
  for (const id of ["joined", "account-admin"]) {
    assert.match(row(id), /waiting for a user to sign in here/);
    assert.doesNotMatch(row(id), /· as\s*</, "no 'as' with no name");
    assert.match(row(id), /data-pending="1"/);
  }
  assert.match(row("joined"), /<strong>You<\/strong>/);
  assert.match(row("account-admin"), /<strong>Account admin<\/strong>/);
  assert.doesNotMatch(row("joined"), /data-remote-user/, "no picker unless the portal lets this login pick");
});

test("the owner/admin picks one of this computer's users for a pending entry", async () => {
  const { card, row, calls } = remoteSection([
    { id: "member:u7", portalUserId: "u7", reason: "granted", osUser: null, pending: true, enabled: true, canChange: true, canPickUser: true },
    { id: "joined", reason: "joined", osUser: "merlyne", pending: false, enabled: true, mine: true, canChange: true, canPickUser: true },
  ], { osUsers: ["merlyne", "arun"] });
  assert.match(row("member:u7"), /<select[^>]*data-remote-user="member:u7"[\s\S]*<option value="merlyne">merlyne<\/option><option value="arun">arun<\/option>/);
  assert.match(row("member:u7"), /data-act="remote-user" data-remote="member:u7"/);
  assert.doesNotMatch(row("joined"), /data-remote-user/, "an entry with a user keeps it");
  card.refresh = async () => {};
  card.host.querySelector = () => null;
  card.host.querySelectorAll = (sel) => (sel === "select[data-remote-user]" ? [{ dataset: { remoteUser: "member:u7" }, value: "arun" }] : []);
  await card.act("remote-user", null, "member:u7");
  assert.deepEqual(calls.filter(([m]) => m !== "AppMageAccountRpc.status"), [["AppMageAccountRpc.setRemoteLoginUser", { id: "member:u7", osUser: "arun" }]]);
});

test("with no users to offer, a pending entry points to the portal page", () => {
  const { row } = remoteSection([{ id: "joined", reason: "joined", osUser: null, pending: true, enabled: true, mine: true, canChange: true, canPickUser: true }]);
  assert.match(row("joined"), /appmage-remote-pick-portal/);
  assert.match(row("joined"), /Choose the user on this computer's page in the AppMage portal/);
});

// "Leave the account" showed WebKitGTK's stock GTK question, and after confirming
// the card sat still for a while. The question is the OS dialog (destructive), and the wait shows
// each step, keeps the card's other actions disabled, and ends with a clear result.
function progressCard(rpcImpl) {
  const calls = [];
  const dialogs = [];
  const handlers = {};
  const socket = { on: (n, f) => { handlers[n] = f; }, off: (n) => { delete handlers[n]; } };
  const panel = {
    log: { warn() {} }, t: (s, r) => String(s).replace(/\{(\w+)\}/g, (_, k) => r?.[k] ?? ""),
    shell: {
      elevationToken: "ELEV-UNLOCK", // Settings unlocked: machine-level actions are available
      appClient: { socket },
      rpc: async (m, p) => { calls.push([m, p]); return rpcImpl(m, p, handlers); },
      destructiveDialog: async (message, options) => { dialogs.push({ message, options }); return panel.answer; },
    },
    answer: true,
  };
  const card = new AppMageAccountCard(panel);
  const paints = [];
  card.host = { innerHTML: "", isConnected: false, querySelector: () => null, querySelectorAll: () => [] };
  card.status = JOINED;
  const paint = card.paint.bind(card);
  card.paint = () => { paint(); paints.push({ busy: card.busy, progress: card.progress && { ...card.progress }, html: card.host.innerHTML }); };
  return { card, panel, calls, dialogs, paints };
}

test("Leave the account asks through the OS dialog, destructive, and never through window.confirm", async () => {
  const confirmCalls = [];
  globalThis.window = { confirm: () => { confirmCalls.push(1); return true; } };
  const { card, panel, calls, dialogs } = progressCard(async (m) => (m.endsWith("status") ? JOINED : { ok: true }));
  panel.answer = false;
  await card.act("release", "aaaaaaaaaaaaaaaa");
  assert.equal(dialogs.length, 1);
  assert.match(dialogs[0].message, /^Leave the account\?/);
  assert.equal(dialogs[0].options.labels.primary, "Leave the account");
  assert.equal(calls.length, 0, "cancelled: nothing is asked of the server");
  assert.equal(confirmCalls.length, 0, "WebKit's stock dialog is never used");
  delete globalThis.window;
});

test("leaving shows each step while it waits, disables the card, and says it is done", async () => {
  const { card, paints } = progressCard(async (m, _p, handlers) => {
    if (m.endsWith("status")) return { ...JOINED, joined: false, logins: JOINED.logins.map((l) => ({ ...l, relation: "unjoined", canRelease: false })) };
    // The server announces its steps while the portal and the local leave take their time.
    await new Promise((r) => setTimeout(r, 200));
    handlers["appmage-account-progress"]?.({ action: "release", step: "portal" });
    await new Promise((r) => setTimeout(r, 30));
    handlers["appmage-account-progress"]?.({ action: "release", step: "leave-here" });
    await new Promise((r) => setTimeout(r, 30));
    return { ok: true, released: true };
  });
  await card.act("release", "aaaaaaaaaaaaaaaa");
  assert.equal(paints[0].busy, true, "busy at once: no second press");
  assert.match(paints[0].html, /data-act="release"[^>]*disabled/, "the card's actions are disabled at once");
  const labels = paints.filter((p) => p.progress?.shown).map((p) => p.progress.label);
  assert.ok(labels.includes("Leaving the account…"), labels.join(" | "));
  assert.ok(labels.includes("Freeing this computer's seat in the portal…"));
  assert.ok(labels.includes("Signing this computer out here…"));
  assert.ok(labels.includes("Updating the account details…"));
  assert.ok(paints.some((p) => p.progress?.shown && p.html.includes('data-testid="appmage-account-progress"')), "a visible status line names the step");
  const last = paints.at(-1);
  assert.equal(last.busy, false);
  assert.match(last.html, /data-testid="appmage-account-notice"[^]*This computer left the account/);
  assert.doesNotMatch(last.html, /role="alert"/);
});

test("a failed leave says why and gives the card back", async () => {
  const { card, paints } = progressCard(async (m) => (m.endsWith("status") ? JOINED : { ok: false, error: "The portal could not be reached." }));
  await card.act("release", "aaaaaaaaaaaaaaaa");
  const last = paints.at(-1);
  assert.equal(last.busy, false);
  assert.match(last.html, /role="alert"[^>]*>The portal could not be reached\./);
  assert.doesNotMatch(last.html, /appmage-account-notice/);
  assert.doesNotMatch(last.html, /data-act="release"[^>]*disabled/);
});

test("every account action shows progress the same way (remote access, sign out, join)", async () => {
  for (const [action, login, remote, label] of [
    ["remote-off", null, "joined", "Turning remote access off…"],
    ["signout", "bbbbbbbbbbbbbbbb", null, "Signing out…"],
    ["join", "aaaaaaaaaaaaaaaa", null, "Joining this computer…"],
  ]) {
    const { card, paints } = progressCard(async (m) => {
      if (m.endsWith("status")) return JOINED;
      await new Promise((r) => setTimeout(r, 200));
      return { ok: true };
    });
    await card.act(action, login, remote);
    assert.ok(paints.some((p) => p.progress?.shown && p.progress.label === label), `${action}: ${label}`);
    assert.equal(paints.at(-1).busy, false);
  }
});

// Machine-level actions sit behind the Settings lock: join, leave and remote
// access are disabled with the lock until Settings is unlocked (one administrator prompt, the
// usual unlock); unlocked they work with no further prompt; locked again, they lock again. A
// non-administrator sees "An administrator must unlock Settings"; personal sign-in is never locked.
function adminCard({ administrator, unlocked, rpcImpl = async () => ({ ok: true }) }) {
  const calls = [];
  const elevations = [];
  const status = { ...JOINED, machineAdmin: { administrator, needsAdministrator: !administrator, scope: "account.machine" },
    remoteAccess: { available: true, logins: [{ id: "joined", osUser: "merlyne", reason: "joined", enabled: true, mine: true, canChange: true }] } };
  const shell = {
    elevationToken: unlocked ? "ELEV-UNLOCK" : null,
    rpc: async (m, p, o) => { calls.push([m, p, o?.elevationToken || null]); return m.endsWith("status") ? status : rpcImpl(m, p, o); },
    destructiveDialog: async () => true,
    requestElevationForApp: async (app, scopes) => { elevations.push(scopes); return "ELEV-PROMPT"; },
    async toggleAdmin() { elevations.push("unlock"); this.elevationToken = "ELEV-UNLOCK"; },
  };
  const panel = { log: { warn() {} }, t: (s, r) => String(s).replace(/\{(\w+)\}/g, (_, k) => r?.[k] ?? ""), shell };
  const card = new AppMageAccountCard(panel);
  const paints = [];
  card.host = { innerHTML: "", isConnected: false, querySelector: () => null, querySelectorAll: () => [] };
  card.status = status;
  const paint = card.paint.bind(card);
  card.paint = () => { paint(); paints.push(card.host.innerHTML); };
  return { card, calls, elevations, paints, status, shell };
}
const disabledAct = (html, act) => new RegExp(`data-act="${act}"[^>]*disabled`).test(html);

test("locked Settings: join, leave and remote access are disabled with the lock; sign-in is not", () => {
  const { card, paints, status } = adminCard({ administrator: true, unlocked: false });
  card.status = { ...status, joined: false, logins: [] };
  card.paint();
  let html = paints.at(-1);
  assert.match(html, /<input type="checkbox" id="appmage-join" disabled>/, "join unticked and locked");
  assert.match(html, /appmage-machine-locked[^]*Unlock Settings to change this\.[^]*data-act="unlock-settings"/);
  assert.ok(!disabledAct(html, "signin"), "personal sign-in stays available");
  card.status = status;
  card.paint();
  html = paints.at(-1);
  assert.ok(disabledAct(rowOf(html, "alex@example.com"), "release"));
  assert.ok(disabledAct(html.split('data-testid="appmage-remote-access"')[1], "remote-off"));
});

test("a non-administrator sees that an administrator must unlock, and no Unlock button", () => {
  const { card, paints } = adminCard({ administrator: false, unlocked: false });
  card.paint();
  assert.match(paints.at(-1), /An administrator must unlock Settings to change this\./);
  assert.doesNotMatch(paints.at(-1), /data-act="unlock-settings"/);
});

test("locked, a machine action sends nothing and asks for no password", async () => {
  const { card, calls, elevations } = adminCard({ administrator: true, unlocked: false });
  await card.act("release", "aaaaaaaaaaaaaaaa");
  await card.act("remote-off", null, "joined");
  assert.equal(calls.filter(([m]) => /releaseMachine|setRemoteLogin/.test(m)).length, 0);
  assert.deepEqual(elevations, [], "no per-click prompt");
});

test("Unlock is the usual Settings unlock; unlocked, actions carry its approval with no further prompt", async () => {
  const { card, calls, elevations, paints, shell } = adminCard({ administrator: true, unlocked: false });
  await card.act("unlock-settings");
  assert.deepEqual(elevations, ["unlock"]);
  assert.ok(!disabledAct(rowOf(paints.at(-1), "alex@example.com"), "release"), "unlocked: enabled");
  await card.act("remote-off", null, "joined");
  await card.act("release", "aaaaaaaaaaaaaaaa");
  const machine = calls.filter(([m]) => /releaseMachine|setRemoteLogin/.test(m));
  assert.deepEqual(machine.map((c) => c[2]), ["ELEV-UNLOCK", "ELEV-UNLOCK"]);
  assert.deepEqual(elevations, ["unlock"], "one prompt in all");
  shell.elevationToken = null; // Settings locked again
  card.paint();
  assert.ok(disabledAct(rowOf(paints.at(-1), "alex@example.com"), "release"), "locked again");
});

test("signing in while locked is personal; unlocked with Join ticked it joins", async () => {
  const locked = adminCard({ administrator: true, unlocked: false });
  locked.card.status = { ...locked.status, joined: false };
  await locked.card.act("signin");
  assert.deepEqual(locked.calls.filter(([m]) => m.endsWith("signIn")).map((c) => c[1]), [{ join: false }]);
  const open = adminCard({ administrator: true, unlocked: true });
  open.card.status = { ...open.status, joined: false };
  open.card.host.querySelector = (sel) => (sel === "#appmage-join" ? { checked: true, disabled: false } : null);
  await open.card.act("signin");
  assert.deepEqual(open.calls.filter(([m]) => m.endsWith("signIn")).map((c) => [c[1], c[2]]), [[{ join: true }, "ELEV-UNLOCK"]]);
});

test("a sign-in that could only be personal says so", async () => {
  const { card, paints, status } = adminCard({ administrator: true, unlocked: true, rpcImpl: async () => ({ ok: true, joinSkipped: "needs-administrator" }) });
  card.status = { ...status, joined: false };
  card.host.querySelector = (sel) => (sel === "#appmage-join" ? { checked: true } : null);
  await card.act("signin");
  assert.match(paints.at(-1), /Signed in for personal use only/);
});

// Leaving an account (reported on a test laptop, 2026-12-08): signed out, the card said only "signed out",
// the computer stayed joined, and there was no Leave anywhere (it lived on a signed-in login's row).
const SIGNED_OUT_JOINED = {
  ok: true, signedIn: false, joined: true, machineId: "m1", logins: [],
  accountState: { state: "joined-signed-out", account: "Omnix (admin@omnix.example)", canLeave: true, summary: "This computer is joined to Omnix (admin@omnix.example); you're signed out." },
};

test("joined and signed out: the card says so and still offers Leave the account", () => {
  const { html } = render(SIGNED_OUT_JOINED);
  assert.match(html, /data-testid="appmage-account-state"[^>]*>This computer is joined to Omnix \(admin@omnix\.example\); you&#39;re signed out\./);
  const leave = html.split('data-testid="appmage-machine-leave"')[1] || "";
  assert.match(leave, /data-act="release"/, "Leave needs no sign-in");
  assert.doesNotMatch(leave, /data-login=/, "it is the computer's, not a login's");
});

test("a signed-in login of this computer's account keeps Leave on its row (no second Leave)", () => {
  const { html } = render({ ...JOINED, accountState: { state: "joined-signed-in", account: "Pro" } });
  assert.doesNotMatch(html, /appmage-machine-leave/);
});

test("signed out, Leave goes to releaseMachine without a login and says what happened", async () => {
  const calls = [];
  const panel = { log: { warn() {}, info() {} }, t: (s, r) => String(s).replace(/\{(\w+)\}/g, (_, k) => r?.[k] ?? ""),
    shell: { elevationToken: "ELEV-UNLOCK", destructiveDialog: async () => true,
      rpc: async (m, p, o) => { calls.push([m, p, o?.elevationToken || null]); return m.endsWith("status") ? { ...SIGNED_OUT_JOINED, joined: false, accountState: { state: "not-joined" } } : { ok: true, released: true, portalNotified: false, portalPending: true, problems: [] }; } } };
  const card = new AppMageAccountCard(panel);
  card.host = { innerHTML: "", isConnected: false, querySelector: () => null, querySelectorAll: () => [] };
  card.status = SIGNED_OUT_JOINED;
  await card.act("release", null);
  assert.deepEqual(calls[0], ["AppMageAccountRpc.releaseMachine", {}, "ELEV-UNLOCK"]);
  assert.match(card.host.innerHTML, /data-testid="appmage-account-notice"[^]*portal couldn&#39;t be told now[^]*which it does by itself/);
});

test("Settings locked again before Leave: the card shows why instead of doing nothing", async () => {
  const panel = { log: { warn() {}, info() {} }, t: (s) => s, shell: { elevationToken: null, destructiveDialog: async () => true, rpc: async () => SIGNED_OUT_JOINED } };
  const card = new AppMageAccountCard(panel);
  card.host = { innerHTML: "", isConnected: false, querySelector: () => null, querySelectorAll: () => [] };
  card.status = SIGNED_OUT_JOINED;
  await card.act("release", null);
  assert.match(card.host.innerHTML, /role="alert"[^>]*>Settings is locked\. Unlock Settings, then try again\./);
});

test("a Leave the server refuses is told in our words, not the service's", async () => {
  const panel = { log: { warn() {}, info() {} }, t: (s) => s, shell: { elevationToken: "ELEV-UNLOCK", destructiveDialog: async () => true,
    rpc: async (m) => (m.endsWith("status") ? SIGNED_OUT_JOINED : { ok: false, code: "ADMIN_REQUIRED", error: "Needs an administrator of this computer." }) } };
  const card = new AppMageAccountCard(panel);
  card.host = { innerHTML: "", isConnected: false, querySelector: () => null, querySelectorAll: () => [] };
  card.status = SIGNED_OUT_JOINED;
  await card.act("release", null);
  assert.match(card.host.innerHTML, /role="alert"[^>]*>Settings is locked\. Unlock Settings, then try again\./);
});

// On the installed system, the account used while trying AppMageOS is offered back.
test("signed out after installing: one click signs back in to the live session's account", async () => {
  const { html, card, calls } = render({ ok: true, signedIn: false, joined: false, logins: [], signBackIn: { email: "person@example.invalid", name: "P" } });
  assert.match(html, /data-act="sign-back-in"[^>]*>[\s\S]*Sign back in as person@example\.invalid/);
  assert.match(html, /data-act="dismiss-sign-back-in"/);
  assert.match(html, /data-act="signin"[^>]*>Use another account/);
  await card.run("sign-back-in");
  await card.run("dismiss-sign-back-in");
  assert.deepEqual(calls.map(([m]) => m), ["AppMageAccountRpc.signBackIn", "AppMageAccountRpc.dismissSignBackIn"]);
  const plain = render({ ok: true, signedIn: false, joined: false, logins: [] }).html;
  assert.doesNotMatch(plain, /sign-back-in/);
});
