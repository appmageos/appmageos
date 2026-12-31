// What the Browser keeps about websites, for the Assistant (B-PERM, B-CLEAR): blocking and asking, never allowing.
import test from "node:test";
import assert from "node:assert/strict";
import { withBrowser } from "./helpers/browser-component-fixture.js";

const ORIGIN = "https://tea.test";

test("a website is blocked or may ask again, and the list shows it", () => withBrowser(async ({ component, contract }) => {
  component._setOriginPermission(ORIGIN, "camera", true);
  assert.equal((await component.setSitePermission({ site: "tea.test", permission: "notifications", state: "block" })).verification.passed, true);
  assert.deepEqual(contract.read("browser.site-permissions").value.sites, [{ origin: ORIGIN, permissions: { camera: "allow", notifications: "block" } }]);
  assert.equal((await component.setSitePermission({ site: `${ORIGIN}/page`, permission: "camera", state: "ask" })).verification.passed, true);
  assert.deepEqual(contract.read("browser.site-permissions").value.sites[0].permissions, { notifications: "block" });
}));

test("allowing is not for the Assistant: it opens the page for the person", () => withBrowser(async ({ component }) => {
  await assert.rejects(component.setSitePermission({ site: ORIGIN, permission: "camera", state: "allow" }), { code: "INVALID_COMMAND_INPUT" });
  let shown;
  component._openBrowserPanel = async (kind, options) => { shown = [kind, options.props.focusOrigin]; };
  await component.openSiteSettings({ site: ORIGIN });
  assert.deepEqual(shown, ["site-settings", ORIGIN]);
}));

test("the data of one website goes; what was not deleted is a failure", () => withBrowser(async ({ component }) => {
  component.bus.clearSiteData = async origin => { assert.equal(origin, ORIGIN); return { ok: true, status: "nothing-stored" }; };
  assert.equal((await component.clearSiteDataOf({ site: ORIGIN })).result.status, "nothing-stored");
  component.bus.clearSiteData = async () => ({ ok: false, error: { message: "g-io" } });
  await assert.rejects(component.clearSiteDataOf({ site: ORIGIN }), error => error.code === "CLEAR_FAILED" && !/g-io/u.test(error.message));
  await assert.rejects(component.clearSiteDataOf({ site: "file:///home" }), { code: "INVALID_COMMAND_INPUT" });
}));

test("the password manager opens; tabs of other computers are listed", () => withBrowser(async ({ component }) => {
  let opened = 0;
  component.logins.manage = async () => { opened += 1; };
  await component.openBrowserPasswords({});
  assert.equal(opened, 1);
  component.accountSync = { stop() {}, otherComputers: [{ computer: "Laptop", updatedAt: null, tabs: [{ url: "https://tea.test/", title: "Tea" }] }] };
  assert.deepEqual((await component.otherComputerTabs({})).result.computers[0].tabs, [{ title: "Tea", url: "https://tea.test/" }]);
}));

test("a private window says nothing about websites, passwords or other computers", () => withBrowser(async ({ component, contract }) => {
  component._setOriginPermission(ORIGIN, "camera", true);
  assert.deepEqual([contract.read("browser.site-permissions").value.sites, (await component.otherComputerTabs({})).result.computers], [[], []]);
  await assert.rejects(component.openBrowserPasswords({}), { code: "PRIVATE_WINDOW" });
}, { incognito: true }));

test("opening the passwords only lists them; unlocking and removing wait for a person's press", () => withBrowser(async ({ component }) => {
  const asked = [], shown = [];
  let answer = { success: false, error: "keyring-locked" };
  component.logins.manager.rpc = async method => { asked.push(method); return answer; };
  component._openBrowserPanel = async (kind, options) => { shown.push([kind, options.props.mode]); return { closed: new Promise(() => {}), close: async () => {} }; };
  await component.openBrowserPasswords({});
  answer = { success: true, items: [{ id: "1", origin: ORIGIN, username: "tea" }] };
  const { result } = await component.openBrowserPasswords({});
  assert.deepEqual(asked, ["OsBrowserRpc.listLogins", "OsBrowserRpc.listLogins"]);
  assert.deepEqual(shown, [["login-decision", "unlock"], ["login-decision", "manage"]]);
  assert.deepEqual(result, { opened: true });
}));

test("the state names the panel that is open, and none after it closed", () => withBrowser(async ({ component, contract }) => {
  const panel = () => contract.read("browser.state").value.openPanel;
  assert.equal(panel(), null);
  component.browserPanel = { kind: "site-settings", handle: {} };
  assert.equal(panel(), "site-settings");
}));
