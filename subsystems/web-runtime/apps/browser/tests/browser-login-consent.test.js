import test from "node:test";
import assert from "node:assert/strict";
import { ElementFixture, withBrowser } from "./helpers/browser-component-fixture.js";

const origin = "https://login.example";
const account = { origin, username: "alice", id: "a" };
const setup = async (component, calls) => {
  component.container = new ElementFixture();
  component.omniboxComponent.securityBadge = new ElementFixture("button");
  component._openBrowserPanel = async (kind, options) => {
    const { LoginDecisionPanel } = await import("../src/client/components/panels/LoginDecisionPanel.js");
    const container = new ElementFixture();
    let close;
    const closed = new Promise(resolve => { close = resolve; });
    const handle = { closed, close: reason => { handle.dismissed = true; close(reason); }, options, container, kind };
    component.testPanel = handle;
    new LoginDecisionPanel({ container, request: {}, el: component.el.bind(component), t: text => text,
      interact: action => options.onInteraction({ action }, handle) }).render(options.props);
    return handle;
  };
  const { id: tabId } = component.newTab({ url: origin + "/sign-in" });
  component.tabs[0].secure = true;
  component.passwordManager.rpc = async (method, params) => {
    calls.push({ method, params });
    if (method === "OsBrowserRpc.loginOffer") return { success: true,
      action: params.username !== "alice" ? "save" : params.password === "unchanged" ? "none" : "update" };
    return { success: true, items: [account] };
  };
  return { origin, tabId, documentId: "synthetic-document" };
};
const nodes = node => [node, ...node.children.flatMap(nodes)];
const trusted = async button => {
  for (const handler of button.listeners.get("click")) await handler({ isTrusted: true });
};

test("page load and synthetic clicks cannot authorize fill, one human choice is single-use", async () => withBrowser(async ({ component, posted }) => {
  const calls = [];
  const form = await setup(component, calls);
  await component.logins.offer(form);
  const choose = nodes(component.testPanel.container).find(el => el.textContent === "alice");
  assert.ok(choose);
  choose.click();
  assert.deepEqual(calls.map(c => c.method), ["OsBrowserRpc.listLogins"]);
  await trusted(choose);
  await trusted(choose);
  assert.deepEqual(calls.map(c => c.method), ["OsBrowserRpc.listLogins", "OsBrowserRpc.fillLogin"]);
  const delivery = { ...calls[1].params, password: "synthetic" };
  assert.equal(component.logins.deliver({ ...delivery, nonce: "wrong" }), false);
  assert.equal(component.logins.deliver(delivery), true);
  assert.equal(component.logins.deliver(delivery), false);
  assert.equal(posted.filter(p => p.script?.includes("__appmageFillCredentials")).length, 1);
}));

test("navigation invalidates both the offer and a pending choice", async () => withBrowser(async ({ component }) => {
  const calls = [];
  const form = await setup(component, calls);
  await component.logins.offer({ ...form, origin: "https://other.example" });
  assert.equal(calls.length, 0);
  await component.logins.offer(form);
  await trusted(nodes(component.testPanel.container).find(el => el.textContent === "alice"));
  component.bus.emit("tab:url", { tabId: form.tabId, url: origin + "/next" });
  assert.equal(component.logins.deliver({ ...calls.at(-1).params, password: "synthetic" }), false);
}));

test("private login submission never requests storage", async () => withBrowser(async ({ component }) => {
  const calls = [];
  const form = await setup(component, calls);
  await component.logins.submitted({ ...form, username: "alice", password: "synthetic" });
  assert.deepEqual(calls, []);
}, { incognito: true }));

test("manager lists metadata, confirms scoped removal, and can undo Never", async () => withBrowser(async ({ component }) => {
  const calls = [];
  await setup(component, calls);
  component.passwordManager.addNeverSave(origin);
  const find = text => nodes(component.testPanel.container).find(el => el.textContent === text);
  await component.logins.manage();
  await trusted(find("Allow saving for " + origin));
  assert.equal(component.passwordManager.isNeverSave(origin), false);
  await trusted(find("Remove"));
  assert.ok(!calls.some(c => c.method === "OsBrowserRpc.deleteLogin"));
  await trusted(find("Confirm removal"));
  assert.deepEqual(calls.find(c => c.method === "OsBrowserRpc.deleteLogin").params,
    { profileId: "default", id: "a", origin });
}));

test("an unchanged submission stays silent and permits the next account offer", async () => withBrowser(async ({ component }) => {
  const calls = [];
  const form = await setup(component, calls);
  await component.logins.submitted({ ...form, username: "alice", password: "unchanged" });
  assert.ok(!component.logins.notice);
  assert.deepEqual(calls.map(c => c.method), ["OsBrowserRpc.loginOffer"]);
  await component.logins.offer(form);
  assert.ok(nodes(component.testPanel.container).some(el => el.textContent === "alice"));
}));

test("save and update require a human decision and do not render a password", async () => withBrowser(async ({ component }) => {
  const calls = [];
  const form = await setup(component, calls);
  const favicon = component.tabs[0].favicon = "data:image/png;base64,YQ==";
  for (const [username, label] of [["alice", "Update"], ["bob", "Save"]]) {
    await component.logins.submitted({ ...form, username, password: "synthetic-value" });
    const panel = component.testPanel;
    assert.equal(panel?.kind, "login-decision");
    assert.equal(panel.options.anchorEl, component.omniboxComponent.securityBadge);
    assert.equal(panel.options.keyboard, "on-demand");
    assert.equal(panel.options.dismissOnOutsideClick, true);
    assert.deepEqual(panel.options.props, { origin, username, favicon, update: label === "Update" });
    const buttons = nodes(panel.container);
    assert.ok(buttons.some(el => el.textContent === origin));
    assert.ok(buttons.some(el => el.textContent === username));
    assert.equal(buttons.some(el => el.textContent === "Never"), label === "Save");
    assert.ok(buttons.every(el => !el.textContent?.includes("synthetic-value")));
    const action = buttons.find(el => el.textContent === label);
    const before = calls.length;
    action.click();
    assert.equal(calls.length, before);
    await trusted(action);
    assert.equal(calls.at(-1).method, "OsBrowserRpc.saveLogin");
    assert.equal(calls.at(-1).params.username, username);
  }
}));

test("a same-site login redirect retains the save decision, a site change cancels it", async () => withBrowser(async ({ component }) => {
  const calls = [];
  const form = await setup(component, calls);
  const saving = component.logins.submitted({ ...form, username: "alice", password: "synthetic" });
  component.bus.emit("tab:url", { tabId: form.tabId, url: origin + "/welcome" });
  await saving;
  const button = nodes(component.testPanel.container).find(el => el.textContent === "Update");
  assert.ok(button);
  component.bus.emit("tab:url", { tabId: form.tabId, url: "https://other.example/" });
  await trusted(button);
  assert.ok(!calls.some(c => c.method === "OsBrowserRpc.saveLogin"));
}));

test("an invalid TLS result cancels outstanding login offers", async () => withBrowser(async ({ component }) => {
  const calls = [];
  const form = await setup(component, calls);
  await component.logins.offer(form);
  component.omniboxComponent.updateSecurityBadge = () => {};
  component.bus.emit("tab:tls", { tabId: form.tabId, secure: false, isHttps: true });
  assert.equal(component.testPanel.dismissed, true);
  await component.logins.offer(form);
  assert.equal(calls.length, 1);
}));

test("an early form offer waits for native TLS confirmation", async () => withBrowser(async ({ component }) => {
  const calls = [];
  const form = await setup(component, calls);
  const tab = component.tabs[0];
  tab.secure = undefined;
  await component.logins.offer(form);
  assert.equal(calls.length, 0);
  component.omniboxComponent.updateSecurityBadge = () => {};
  component.bus.emit("tab:tls", { tabId: form.tabId, secure: true, isHttps: true });
  await Promise.resolve();
  assert.equal(calls.length, 1);
}));

test("a login link retires the result prompt and rescans after URL and load events", async () => withBrowser(async ({ component, posted }) => {
  const calls = [];
  const form = await setup(component, calls);
  const emit = (name, data) => component.bus.emit("tab:" + name, { tabId: form.tabId, ...data });
  for (const dismiss of [false, true]) {
    await component.logins.submitted({ ...form, username: "alice", password: "changed" });
    emit("loading", { isLoading: true });
    emit("url", { url: origin + "/done" });
    emit("loading", { isLoading: false });
    emit("tls", { secure: true, isHttps: true });
    assert.ok(component.testPanel);
    if (dismiss) component.logins.reset();
    const before = posted.length;
    emit("loading", { isLoading: true });
    emit("url", { url: origin + "/login" });
    emit("loading", { isLoading: false });
    emit("tls", { secure: true, isHttps: true });
    assert.ok(!component.logins.notice);
    assert.ok(posted.slice(before).some(p => p.script?.includes("__appmageScanLogin")));
    await component.logins.offer(form);
    assert.ok(nodes(component.testPanel.container).some(el => el.textContent === "alice"));
  }
}));

test("late decision cannot follow a second same-origin navigation", async () => withBrowser(async ({ component }) => {
  const form = await setup(component, []);
  const saving = component.logins.submitted({ ...form, username: "alice", password: "changed" });
  for (const path of ["/done", "/login"]) component.bus.emit("tab:url", { tabId: form.tabId, url: origin + path });
  await saving;
  assert.ok(!component.testPanel);
}));

test("generic panel completion cannot approve saving", async () => withBrowser(async ({ component }) => {
  const calls = [];
  const form = await setup(component, calls);
  await component.logins.submitted({ ...form, username: "bob", password: "changed" });
  component.testPanel.close({ reason: "action", action: "save" });
  await Promise.resolve();
  await trusted(nodes(component.testPanel.container).find(el => el.textContent === "Save"));
  assert.ok(!calls.some(c => c.method === "OsBrowserRpc.saveLogin"));
}));

test("a replaced form retires only its own account picker", async () => withBrowser(async ({ component }) => {
  const form = await setup(component, []);
  await component.logins.offer(form);
  const prior = component.testPanel;
  await component.logins.offer({ ...form, invalidated: true });
  assert.equal(prior.dismissed, true);
  await component.logins.offer({ ...form, documentId: "next" });
  await component.logins.offer({ ...form, invalidated: true });
  assert.ok(component.testPanel && component.testPanel !== prior);
}));

test("a fast submit can finish before the result URL arrives in the same native batch", async () => withBrowser(async ({ component }) => {
  const calls = [];
  const form = await setup(component, calls);
  const emit = (name, detail) => component.bus.emit("tab:" + name, { tabId: form.tabId, ...detail });
  for (const start of [false, true]) {
    await component.logins.submitted({ ...form, username: "bob", password: "changed" });
    const handle = component.testPanel;
    let closed = false;
    handle.closed.then(() => { closed = true; });
    if (start) emit("loading", { isLoading: true });
    emit("loading", { isLoading: false });
    emit("url", { url: origin + "/done" });
    await Promise.resolve();
    assert.equal(closed, false, "the result URL is part of the submission");
    emit("url", { url: origin + "/sign-in" });
    await Promise.resolve();
    assert.equal(closed, true, "leaving the result closes the decision");
  }
}));

test("native coalescing drains the latest tab events in emission order", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../../../shell/src/browser.rs", import.meta.url), "utf8");
  const batch = source.slice(source.indexOf("fn dispatch_browser_event("), source.indexOf("fn dispatch_browser_event_now("));
  assert.ok(!batch.includes("by_key.into_values()"), "unordered native hash-map iteration can reverse URL and finish");
  assert.ok(batch.includes("queue_latest("));
});

test("picker is anchored, recent first and has no default choice", async () => withBrowser(async ({ component }) => {
  const calls = [];
  const form = await setup(component, calls);
  component.passwordManager.list = async () => ({ success: true, items: [account, { ...account, username: "bob", id: "b" }] });
  component.passwordManager.recordUse("b", 1700000000000);
  await component.logins.offer(form);
  const panel = component.testPanel;
  assert.equal(panel?.options.props.mode, "choose");
  assert.equal(panel.options.anchorEl, component.omniboxComponent.securityBadge);
  assert.ok(!component.logins.notice);
  const buttons = nodes(panel.container).filter(el => el.getAttribute("data-login-action")?.startsWith("choose-"));
  assert.deepEqual(buttons.map(el => el.textContent), ["bob", "alice"]);
  assert.ok(nodes(panel.container).some(el => el.getAttribute("datetime") === "2023-11-14T22:13:20.000Z"));
  buttons[0].click();
  assert.equal(calls.length, 0);
  await trusted(buttons[1]);
  assert.equal(calls[0].params.id, "a");
}));

test("locked Wallet requires a human click on the anchored unlock prompt", async () => withBrowser(async ({ component }) => {
  const calls = [];
  const form = await setup(component, calls);
  component.passwordManager.list = async () => calls.length ? { success: true, items: [account] } : { success: false, error: "keyring-locked" };
  await component.logins.offer(form);
  assert.equal(component.testPanel?.options.props.mode, "unlock");
  const unlock = nodes(component.testPanel.container).find(el => el.textContent === "Unlock Wallet");
  unlock.click();
  assert.equal(calls.length, 0);
  await trusted(unlock);
  assert.equal(component.testPanel.options.props.mode, "choose");
  assert.deepEqual(calls.map(c => c.method), ["OsBrowserRpc.unlockLogins"]);
}));

test("manager groups accounts by site and removes only the confirmed row", async () => withBrowser(async ({ component }) => {
  const calls = [];
  await setup(component, calls);
  component.passwordManager.list = async () => ({ success: true, items: [account, { ...account, username: "bob", id: "b" }] });
  await component.logins.manage();
  assert.equal(component.testPanel?.options.props.mode, "manage");
  const find = action => nodes(component.testPanel.container).find(el => el.getAttribute("data-login-action") === action);
  assert.equal(nodes(component.testPanel.container).filter(el => el.textContent === origin).length, 1);
  await trusted(find("remove-1"));
  assert.equal(calls.length, 0);
  await trusted(find("confirm"));
  assert.equal(calls[0].params.id, "b");
}));

test("only an acknowledged successful fill changes recency", async () => withBrowser(async ({ component }) => {
  const calls = [];
  const form = await setup(component, calls);
  for (const result of [false, true]) {
    component.bus.request = async () => ({ ok: true, result });
    await component.logins.offer(form);
    await trusted(nodes(component.testPanel.container).find(el => el.textContent === "alice"));
    assert.equal(component.logins.deliver({ ...calls.at(-1).params, password: "synthetic" }), true);
    await Promise.resolve();
    assert.equal(component.passwordManager.bySiteAndRecency([account])[0].lastUsed > 0, result);
  }
}));


test("Escape cancels removal back to the manager and only final dismissal restores focus", async () => withBrowser(async ({ component, posted }) => {
  const calls = [];
  const { tabId } = await setup(component, calls);
  component.passwordManager.list = async () => ({ success: true, items: [account] });
  await component.logins.manage();
  await trusted(nodes(component.testPanel.container).find(el => el.getAttribute("data-login-action") === "remove-0"));
  assert.equal(component.testPanel.options.props.mode, "remove");
  component.testPanel.close({ reason: "escape" });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(component.testPanel.options.props.mode, "manage");
  assert.equal(component.testPanel.options.keyboard, "on-demand");
  assert.equal(calls.length, 0);
  component.testPanel.close({ reason: "escape" });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(posted.at(-1).action, "focus_active_tab");
  assert.equal(posted.at(-1).tabId, tabId);
}));

test("a picker never sends remote icons or refocuses a replacement tab", async () => withBrowser(async ({ component, posted }) => {
  const form = await setup(component, []);
  component.tabs[0].favicon = "https://example.invalid/remote.png";
  await component.logins.offer(form);
  assert.equal(component.testPanel.options.keyboard, "on-demand");
  assert.equal(component.testPanel.options.props.favicon, undefined);
  component.activeTabId = "replacement";
  component.testPanel.close({ reason: "escape" });
  await Promise.resolve();
  assert.ok(!posted.some(event => event.action === "focus_active_tab"));
}));

test("only a trusted manager click opens the recorded conversation and thread ids stay out of the panel", async () => withBrowser(async ({ component }) => {
  const calls = [];
  await setup(component, calls);
  const uses = [{ time: Date.now(), origin, outcome: "filled", threadId: "private-thread" }];
  component.passwordManager.list = async () => ({ success: true, items: [{ ...account, assistantUses: uses }] });
  component.rpc = async (method, data) => { calls.push({ method, data }); };
  await component.logins.manage();
  const panel = component.testPanel;
  assert.ok(!JSON.stringify(panel.options.props).includes("private-thread"));
  const button = nodes(panel.container).find(el => el.getAttribute("data-login-action") === "use-0-0");
  assert.ok(button);
  button.click();
  assert.equal(calls.length, 0);
  await trusted(button);
  assert.deepEqual(calls, [{ method: "DesktopAppRegistryRpc.launchApp", data: { id: "org.appmage.Agent", threadId: "private-thread" } }]);
}));

test("click-away leaves focus alone and field changes do not reopen a dismissed form", async () => withBrowser(async ({ component, posted }) => {
  const form = await setup(component, []);
  await component.logins.offer(form);
  const panel = component.testPanel;
  panel.close({ reason: "outside-click" });
  await Promise.resolve();
  assert.ok(!posted.some(e => e.action === "focus_active_tab"));
  await component.logins.offer(form);
  assert.equal(component.testPanel, panel);
  component.logins.requestSuggestions();
  assert.match(posted.at(-1).script, /__appmageScanLogin.*true/u);
  await component.logins.offer({ ...form, explicit: true });
  assert.notEqual(component.testPanel, panel);
  const next = component.testPanel;
  next.close({ reason: "escape" });
  await Promise.resolve();
  await component.logins.offer({ ...form, documentId: "new-form" });
  assert.notEqual(component.testPanel, next);
}));
