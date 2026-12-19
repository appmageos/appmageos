// ASSIST-browserform (showcase rehearsal, 2026-12-08). Scene 6: "fill in the enquiry form ...
// and send it" asked for browser.page.type once per field; the turn waited on the first approval
// with an empty reply and nothing reached the inbox. A form is now one browser.page.fill, or one
// browser.page.submit with fields (one approval that shows every value), and ticking an agreement
// box is approved by the person every time. Scene 8: "create new app x" (named inputs not in its
// usage) and "files read {path}" (one of a list under its singular name) were refused INVALID_ARGS.
import test from "node:test";
import assert from "node:assert/strict";
import { AgentCatalogue } from "../src/server/ai/catalogue/AgentCatalogue.js";
import { createCommandRegistry } from "../src/server/ai/commands/index.js";
import * as toolLoop from "../src/server/ai/tools/AgentToolLoop.js";

const { AgentToolLoop } = toolLoop;
const agreementWords = (...a) => { assert.equal(typeof toolLoop.agreementWords, "function", "agreementWords is exported"); return toolLoop.agreementWords(...a); };
import { AgentToolRegistry } from "../src/server/ai/tools/AgentToolRegistry.js";
import { BUILT_IN_PROFILES, normalizeProfile } from "../src/server/ai/permissions/PermissionProfiles.js";

const log = { info() {}, warn() {}, error() {}, debug() {} };
const catalogue = await new AgentCatalogue().load();
const DEFAULT = normalizeProfile(BUILT_IN_PROFILES.find((p) => p.id === "default"));
const target = { surface: "app:browser", appId: "org.appmage.Browser", windowInstanceId: "w", controllerInstanceId: "c", generation: 4 };
const appTarget = async () => ({ target });

test("the catalogue offers one step for a form: fill it, or fill and send it", () => {
  const first = (q) => catalogue.find(q, { limit: 3 }).entries[0]?.id;
  assert.equal(first("fill in the enquiry form on this page"), "app:org.appmage.Browser:browser.page.fill");
  assert.equal(first("fill in the contact form on this page and submit it"), "app:org.appmage.Browser:browser.page.submit");
  const fill = catalogue.get("app:org.appmage.Browser:browser.page.fill");
  assert.equal(fill.risk, "local-write");
  assert.ok(fill.input.properties.fields.items.properties.checked, "boxes are ticked with checked");
  assert.ok(catalogue.get("app:org.appmage.Browser:browser.page.submit").input.properties.fields, "submit takes fields too");
});

test("do browser.page.submit with fields is one os_semantic_ui call; a number said for a text value is that text", async () => {
  const registry = createCommandRegistry({ catalogue });
  const out = await registry.resolve({ cmd: "do app:org.appmage.Browser:browser.page.submit", args: {
    fields: [{ text: "Full name", value: "Test" }, { text: "Quantity", value: 2 }, { text: "I agree that Upright Index may contact me", checked: "true" }],
    agree: "I agree that Upright Index may contact me about this enquiry." } }, { appTarget });
  assert.equal(out.ops.length, 1, JSON.stringify(out));
  assert.equal(out.ops[0].tool, "os_semantic_ui");
  assert.equal(out.ops[0].args.id, "browser.page.submit");
  assert.deepEqual(out.ops[0].args.value.fields.map((f) => f.value ?? f.checked), ["Test", "2", true]);
});

test("an os call nested as an app command's input runs with its args (live turn 4)", async () => {
  const registry = createCommandRegistry({ catalogue });
  const out = await registry.resolve({ cmd: "do app:org.appmage.Browser:browser.page.follow-link", args: { cmd: "do app:org.appmage.Browser:browser.page.follow-link", args: { ref: 12 } } }, { appTarget });
  assert.deepEqual(out.ops?.[0]?.args?.value, { ref: 12 }, JSON.stringify(out));
});

test("ticking an agreement box asks the person every time, with its words; never in a run that cannot ask", () => {
  const args = { target, kind: "command", id: "browser.page.submit", value: { fields: [{ text: "Full name", value: "Test" }], agree: "I agree that Upright Index may contact me about this enquiry." } };
  assert.equal(agreementWords("os_semantic_ui", { ...args, value: { fields: [] } }), null);
  assert.equal(agreementWords("os_semantic_ui", { ...args, id: "browser.page.click" }), null);
  const allowAll = normalizeProfile({ ...DEFAULT, id: "p", rules: [...DEFAULT.rules, { kind: "app", pattern: "*", action: "allow" }] });
  for (const policy of [{ mode: "auto", profile: DEFAULT }, { mode: "assisted", profile: allowAll }]) {
    const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, { chat: async () => ({}) }, log);
    loop.policyByThread.set("t1", policy);
    const decision = loop._decide("os_semantic_ui", args, { threadId: "t1" });
    assert.deepEqual([decision.decision, decision.everyTime], ["ask", true]);
    assert.match(decision.reason, /Send this form and agree on your behalf to: "I agree that Upright Index may contact me about this enquiry\."/u);
    loop.planApprovals.grant("t1", [{ tool: "os_semantic_ui", args }], { byUser: true, lifetime: { type: "conversation" } });
    assert.equal(loop._decide("os_semantic_ui", args, { threadId: "t1" }).everyTime, true, "a plan grant does not stand in for the person");
  }
  const locked = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, { chat: async () => ({}) }, log);
  locked.policyByThread.set("t1", { mode: "locked", profile: DEFAULT });
  assert.equal(locked._decide("os_semantic_ui", args, { threadId: "t1" }).decision, "deny");
});

test("the approval card shows each field's value and the agreement", () => {
  const registry = new AgentToolRegistry({}, log);
  const text = registry.describeAction("os_semantic_ui", { target, kind: "command", id: "browser.page.submit",
    value: { fields: [{ text: "Full name", value: "Test" }, { text: "Email", value: "a@example.com" }, { text: "Contact me", checked: true }], agree: "I agree that X may contact me." } });
  // test laptop live turn 2: a ticked box showed as "undefined" on the card.
  assert.equal(text, 'Fill in and send the form on the Browser page: Full name: "Test", Email: "a@example.com", Contact me: tick; agree to "I agree that X may contact me."');
});

test("scene 8: a list given under its singular name is that list", async () => {
  const registry = createCommandRegistry({});
  const out = await registry.resolve({ cmd: "files read", args: { path: "~/Projects/app/app.json" } });
  assert.deepEqual(out.ops, [{ tool: "read_file", args: { path: "~/Projects/app/app.json" } }], JSON.stringify(out));
});

test("scene 8: a command's usage shows the named inputs it requires", async () => {
  const registry = createCommandRegistry({});
  // A short positional choice shows its values (2bff9c83, showcase s08: "<kind>" read as free text).
  assert.equal(registry.usage("create new"), "create new <theme|widget|applet|experience|app> <id> {name, request}");
  assert.match(registry.quickReference(["*"]), /new <theme\|widget\|applet\|experience\|app> <id> \{name, request\}/u);
  assert.equal(registry.usage("files read"), "files read <paths>", "nothing added when every input is positional or optional");
});
