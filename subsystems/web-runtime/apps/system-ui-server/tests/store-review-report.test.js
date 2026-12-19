// Publishing Omnix with auto-review on worked, but no AI review report was visible:
// the store's review report reaches App Center. A
// reviewed creation gets "View review", which opens a readable dialog with the verdict, summary and
// the five checks; nothing raw is shown.
import test from "node:test";
import assert from "node:assert/strict";
import { storeStateFor, reviewReport } from "../src/server/creations/StoreCreationState.js";
import AppStoreService from "../src/server/services/AppStoreService.js";

const t = (s, vars = {}) => s.replace(/\{(\w+)\}/gu, (m, k) => vars[k] ?? m);
const esc = (v) => String(v ?? "").replace(/[&<>"]/gu, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

const REPORT = {
  version: 1, verdict: "needs-person", decision: "waiting", summary: "It reads contacts without saying why.", outcome: "A store reviewer decides. The AI review found problems.",
  checks: [
    { id: "security", label: "Security and permissions", result: "warning", severity: "medium", note: "It asks to read your contacts. A store reviewer checks these." },
    { id: "privacy", label: "Privacy", result: "warning", severity: "medium", note: "AI review: the listing does not say why it reads contacts." },
    { id: "content", label: "Content policy", result: "pass", severity: "none", note: "Nothing found." },
    { id: "functionality", label: "Works and launches", result: "pass", severity: "none", note: "Nothing found." },
    { id: "listing", label: "Store listing", result: "not-checked", severity: "none", note: "<b>Not checked</b>" },
  ],
  ai: { ran: true, model: "gemini-4-hydrogen" }, reviewedAt: "2026-12-08T10:00:00.000Z",
};
const creation = { id: "app.omnix.app", project: "app-omnix", projectHere: true };
const sub = (status, extra = {}) => ({ submissionId: "s1", appId: "app.omnix.app", status, version: "1.0.5", createdAt: "2026-12-08T09:00:00Z", ...extra });

test("a reviewed creation offers View review and carries the report; one without a report does not", () => {
  const published = storeStateFor({ creation, submissions: [sub("published", { review: REPORT })], myApps: [{ appId: "app.omnix.app", status: "active", latest: "1.0.5" }], signedIn: true });
  assert.ok(published.secondary.includes("view-review"));
  assert.equal(published.review.version, "1.0.5");
  assert.equal(published.review.verdict, "needs-person");
  assert.deepEqual(published.review.checks.map((c) => c.id), ["security", "privacy", "content", "functionality", "listing"]);
  const waiting = storeStateFor({ creation, submissions: [sub("in-review", { review: REPORT })], signedIn: true });
  assert.ok(waiting.secondary.includes("view-review"));
  const none = storeStateFor({ creation, submissions: [sub("in-review")], signedIn: true });
  assert.ok(!none.secondary.includes("view-review"));
  assert.equal(none.review, null);
  // Unknown values from the network are not passed on as they are.
  const odd = reviewReport({ ...REPORT, verdict: "<script>", checks: [{ id: "security", result: "weird", severity: "huge", note: "n" }, { id: "nope" }] });
  assert.deepEqual([odd.verdict, odd.checks.length, odd.checks[0].result, odd.checks[0].severity], ["incomplete", 1, "not-checked", "none"]);
});

test("the device's submission summary keeps the review report", () => {
  const summary = AppStoreService.prototype.summary.call({}, sub("published", { review: REPORT }));
  assert.equal(summary.review.verdict, "needs-person");
  assert.equal(summary.review.checks.length, 5);
});

test("View review opens a readable report dialog: verdict, summary, each check with its result, severity and note", async () => {
  const { MyCreationsView, CREATION_ACTIONS } = await import("../../app-center/src/client/StoreViews.js");
  assert.equal(CREATION_ACTIONS["view-review"].label, "View review");
  const element = () => ({ innerHTML: "", className: "", children: [], appendChild(c) { this.children.push(c); return c; }, addEventListener() {}, setAttribute() {},
    querySelector: () => null, querySelectorAll: () => [], remove() { this.removed = true; }, focus() {} });
  const savedDocument = globalThis.document;
  globalThis.document = { createElement: element };
  try {
    const host = { t, escape: esc, setStatus: () => {}, workspaceHost: element(), rpc: async () => ({ ok: true }) };
    const view = new MyCreationsView(host);
    const store = storeStateFor({ creation, submissions: [sub("published", { review: REPORT })], myApps: [{ appId: "app.omnix.app", status: "active", latest: "1.0.5" }], signedIn: true });
    view.data = { creations: [{ ...creation, name: "Omnix", store }], account: { signedIn: true } };
    await view.act("view-review", { ...creation, name: "Omnix", store }, null);
    const html = host.workspaceHost.children[0].innerHTML;
    for (const words of ["Omnix", "Store review of version 1.0.5", "A store reviewer decides", "It reads contacts without saying why.", "Security and permissions", "Needs a look",
      "Medium severity", "Privacy", "the listing does not say why it reads contacts", "Content policy", "Passed", "Store listing", "Not checked", "AI model gemini-4-hydrogen"]) assert.ok(html.includes(words), words);
    assert.ok(html.includes("&lt;b&gt;Not checked&lt;/b&gt;"), "notes are escaped");
    assert.doesNotMatch(html, /needs-person|"checks"|\{"/u, "no raw JSON or record values");
  } finally {
    globalThis.document = savedDocument;
  }
});
