// 2026-12-10 showcase s12 (Orion, "delete the 2025 screenshots"): the watcher pressed "Approve 9 actions for this
// task up front", yet no frame showed a card. Reproduced on a test VM: a card drawn while the resident Assistant window
// was hidden kept its entry fade at opacity 0 once shown (getAnimations() empty, computed opacity "0"), so it was in
// the DOM, clickable and invisible. The card must be on screen whenever an approval is pending.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { OsAgentApp } from "../src/client/components/OsAgentApp.js";

const source = readFileSync(new URL("../src/client/components/OsAgentApp.js", import.meta.url), "utf8");

test("the approval card's entry never fades: its animation does not touch opacity", () => {
  const rule = source.match(/\.aga-approval-container \{[^}]*\}/u)?.[0];
  assert.ok(rule, "approval container rule");
  const name = rule.match(/animation:\s*([\w-]+)/u)?.[1];
  if (!name) return; // no entry animation at all is fine
  const frames = source.match(new RegExp(`@keyframes ${name} \\{([^\\n]*)\\}`, "u"))?.[1];
  assert.ok(frames, `keyframes ${name}`);
  assert.doesNotMatch(frames, /opacity/u, `${name}: ${frames}`);
});

test("a request for the open conversation that this window has not shown is fetched and shown", async () => {
  const oldWindow = globalThis.window, oldDocument = globalThis.document;
  globalThis.window = new EventTarget(); globalThis.document = { removeEventListener() {}, createElement() { return {}; } };
  try {
    const c = Object.create(OsAgentApp.prototype);
    let rendered = 0;
    const approval = { id: "ap-1", toolName: "request_permissions", description: "Approve 9 actions for this task up front" };
    Object.assign(c, { threadId: "t1", pendingApproval: null, _streamingMsg: null, log: { warn() {} },
      rpc: async (method, params) => { assert.equal(method, "AiAgentRpc.getActiveTurnStatus"); assert.equal(params.threadId, "t1"); return { status: "pendingApproval", approval }; },
      _renderAll() { rendered += 1; } });
    await c._reconcileApprovalRequest();
    assert.equal(c.pendingApproval, approval);
    assert.equal(rendered, 1);
    await c._reconcileApprovalRequest(); // already shown: nothing redrawn
    assert.equal(rendered, 1);
  } finally { globalThis.window = oldWindow; globalThis.document = oldDocument; }
});

test("the window listens for approval requests and redraws a pending card when shown again", () => {
  assert.match(source, /on\?\.\("agent:approval-request", this\._approvalRequestHandler\)/u);
  assert.match(source, /addEventListener\("visibilitychange", this\._visibleHandler\)/u);
  assert.match(source, /off\?\.\("agent:approval-request", this\._approvalRequestHandler\)/u);
});

test("password banners never offer timed or remembered access", () => {
  for (const toolName of ["secret_fill", "secret_generate", "other"]) {
    const root = { style: {}, querySelectorAll: () => [], querySelector: () => null };
    OsAgentApp.prototype._renderApprovalBanner.call({
      approvalBannerContainer: root, pendingApproval: { toolName, remember: { pattern: "*" } },
      t: x => x, _startApprovalCountdown() {}
    });
    assert.equal(root.innerHTML.includes("aga-approve-timed"), toolName === "other");
    assert.equal(root.innerHTML.includes('data-panel="remember"'), toolName === "other");
    if (toolName !== "other") assert.match(root.innerHTML, /permission profile/);
  }
});

test("an action no 15-minute allowance can cover does not offer one", () => {
  for (const timed of [undefined, false]) {
    const root = { style: {}, querySelectorAll: () => [], querySelector: () => null };
    OsAgentApp.prototype._renderApprovalBanner.call({ approvalBannerContainer: root, pendingApproval: { toolName: "run_shell_command", ...(timed === false ? { timed } : {}) }, t: x => x, _startApprovalCountdown() {} });
    assert.equal(root.innerHTML.includes("aga-approve-timed"), timed !== false);
    assert.ok(root.innerHTML.includes("aga-approve-once"));
  }
});

test("root work: the card leads with the plain words, whole, and keeps the script behind Show script", () => {
  const root = { style: {}, querySelectorAll: () => [], querySelector: () => null };
  const words = "Deletes the old printer drivers, which cannot be undone, ".repeat(9);
  OsAgentApp.prototype._renderApprovalBanner.call({ approvalBannerContainer: root, pendingApproval: { toolName: "run_privileged", description: words, formattedInput: "rm -rf /usr/share/cups/old", elevation: "agent.run-privileged" }, t: x => x, _startApprovalCountdown() {} });
  const html = root.innerHTML;
  assert.ok(html.indexOf(words) < html.indexOf("Show script"));
  assert.match(html, /class="aga-approval-what is-whole"/u);
  assert.match(html, /data-panel="details" hidden>[^]*rm -rf/u, "closed until it is asked for");
  assert.match(html, /The Assistant wrote this description/u);
});

test("a private read: the card shows the question and all the call does, whole", () => {
  const root = { style: {}, querySelectorAll: () => [], querySelector: () => null };
  const reason = "After reading example.com, the Assistant wants to read your clipboard.";
  const does = "Run shell command: os-cfg rpc call ClipboardRpc.read; touch notes.txt";
  const approval = { toolName: "run_shell_command", description: `${reason} ${does}`, permission: { reason, privateRead: { kind: "clipboard", source: "example.com" } } };
  OsAgentApp.prototype._renderApprovalBanner.call({ approvalBannerContainer: root, pendingApproval: approval, t: (text, vars = {}) => text.replace(/\{\{(\w+)\}\}/gu, (_, key) => vars[key]), _startApprovalCountdown() {} });
  assert.match(root.innerHTML, /class="aga-approval-what is-whole"/u);
  assert.ok(root.innerHTML.includes(reason) && root.innerHTML.includes(does));
});

test("a long call scrolls in its own box: the question and the buttons are outside of it", () => {
  const root = { style: {}, querySelectorAll: () => [], querySelector: () => null };
  const reason = "After reading example.com, the Assistant wants to read your clipboard.";
  const does = `Run shell command: ${"echo one two three; ".repeat(115)}`.trim();
  const card = (approval) => { OsAgentApp.prototype._renderApprovalBanner.call({ approvalBannerContainer: root, pendingApproval: approval, t: (text, vars = {}) => text.replace(/\{\{(\w+)\}\}/gu, (_, key) => vars[key]), _startApprovalCountdown() {} }); return root.innerHTML; };
  for (const approval of [{ toolName: "run_shell_command", description: `${reason} ${does}`, permission: { reason, privateRead: { kind: "clipboard", source: "example.com" } } },
    { toolName: "run_privileged", description: does, elevation: "agent.run-privileged" }]) {
    const html = card(approval);
    const box = /<span class="aga-approval-does" tabindex="0"[^>]*>([^<]*)<\/span>/u.exec(html);
    assert.equal(box?.[1], does, "all of it, reachable with the keyboard");
    assert.ok(html.indexOf("aga-approve-once") > box.index && html.indexOf("aga-deny") > box.index);
    if (approval.permission) assert.ok(html.indexOf(reason) >= 0 && html.indexOf(reason) < box.index);
  }
  const rule = /\.aga-approval-does \{([^}]*)\}/u.exec(source)?.[1] || "";
  assert.match(rule, /max-block-size: min\(\d+vh/u, "a part of the window, whatever the text size");
  assert.match(rule, /overflow-y: auto/u);
});

test("a description nobody could check: the card says so as an alert and shows the script opened", async () => {
  const root = { style: {}, querySelectorAll: () => [], querySelector: () => null };
  const approval = { toolName: "run_privileged", description: "Frees disk space.", formattedInput: "rm -rf /home/anna/Pictures", elevation: "agent.run-privileged", descriptionUnchecked: true };
  OsAgentApp.prototype._renderApprovalBanner.call({ approvalBannerContainer: root, pendingApproval: approval, t: x => x, _startApprovalCountdown() {} });
  assert.match(root.innerHTML, /role="alert">This description could not be checked\./u);
  assert.match(root.innerHTML, /data-panel="details"><[^]*rm -rf/u, "open");
  assert.match(root.innerHTML, /data-panel="details" aria-expanded="true"/u);
  assert.doesNotMatch(root.innerHTML, /The Assistant wrote this description/u);
});

test("a remembered command that depends on its folder says which folder", () => {
  for (const exact of [true, false]) {
    const root = { style: {}, querySelectorAll: () => [], querySelector: () => null };
    OsAgentApp.prototype._renderApprovalBanner.call({ approvalBannerContainer: root, pendingApproval: { toolName: "run_shell_command", description: "x", remember: { pattern: "./install.sh", exact, folder: "~/tools" } }, t: x => x, _startApprovalCountdown() {} });
    assert.match(root.innerHTML, /Only in the folder ~\/tools/u);
  }
});

test("password timeline cards have two choices and a profile hint", async () => {
  const { AgentMessageTimeline } = await import("../src/client/components/AgentMessageTimeline.js");
  const original = globalThis.document;
  const el = () => ({ children: [], dataset: {}, style: {}, setAttribute() {}, addEventListener() {},
    querySelector() {}, append(...items) { this.children.push(...items); }, appendChild(item) { this.append(item); } });
  globalThis.document = { createElement: el };
  try {
    for (const toolName of ["secret_fill", "secret_generate", "other"]) {
      const host = Object.create(AgentMessageTimeline.prototype);
      host.host = { t: x => x };
      const card = host._renderApprovalCard({ id: "one", approval: { toolName } });
      assert.equal(card.children.at(-1).children.length, toolName === "other" ? 3 : 2);
      if (toolName !== "other") assert.match(card.children[1].innerHTML, /permission profile/);
    }
  } finally { if (original === undefined) delete globalThis.document; else globalThis.document = original; }
});

test("in a low window the draft makes way for a waiting question, and the buttons stay in view", () => {
  const start = source.indexOf("@media (max-height: 640px) {"), low = source.slice(start, source.indexOf("\n    }", start));
  assert.ok(start > 0, "rules for a low window");
  const rule = (part) => low.split("\n").find((line) => line.includes(`${part} {`)) || "";
  assert.match(rule(".aga-input"), /max-block-size: calc\(1lh/u, "a draft of several lines pushed the question out at the top");
  assert.match(rule("> .aga-approval-container"), /min-block-size: 0;.*overflow-y: auto/u, "what doesn't fit can be scrolled to");
  assert.match(rule(".aga-approval-actions"), /position: sticky; inset-block-end: 0/u);
  assert.match(rule(".aga-dock:has(.aga-approval-banner)"), /max-block-size: 100%/u);
});
