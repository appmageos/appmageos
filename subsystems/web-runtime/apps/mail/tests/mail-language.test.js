// Mail in the person's language and direction (docs/usage.md L1).
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { OsMailApp } from "../src/client/components/OsMailApp.js";
import { MailStateStore } from "../src/client/MailStateStore.js";
import { MailDetailPane } from "../src/client/components/MailDetailPane.js";
import { MailMessageList } from "../src/client/components/MailMessageList.js";
import { ScreenElement } from "./helpers/composer-screen.js";

const client = new URL("../src/client/", import.meta.url), i18n = new URL("../../system-ui-server/src/client/i18n/", import.meta.url);
const read = (base, name) => readFile(new URL(name, base), "utf8");
const sources = async () => Promise.all([...(await readdir(client)).filter((n) => n.endsWith(".js")), ...(await readdir(new URL("components/", client))).map((n) => `components/${n}`)].map(async (name) => [name, await read(client, name)]));

/** The panes in a made-up language in which every translated word starts with "~". */
async function inOtherLanguage(run) {
  const names = ["translationManager", "document", "window", "localStorage"], before = names.map((n) => globalThis[n]);
  globalThis.translationManager = { t: (key, values = {}) => `~${key.replace(/\{(\w+)\}/gu, (_, n) => values[n] ?? "")}` };
  globalThis.document = { createElement: (n) => new ScreenElement(n), addEventListener() {}, body: new ScreenElement("body") };
  globalThis.window ||= globalThis; globalThis.localStorage = { getItem: () => null, setItem() {} };
  const store = new MailStateStore({ rpc: async () => ({}) });
  try { await run(store); } finally { store.destroy(); names.forEach((n, i) => { globalThis[n] = before[i]; }); }
}
const mail = (id, more = {}) => ({ id, threadId: "t", subject: "S", date: "2026-12-20T10:00:00Z", flags: { unread: true }, from: { name: "Ada", address: "ada@example.test" }, to: [], bodyText: "Hi", attachments: [{ filename: "a.pdf", sizeBytes: 3 }, { filename: "b.pdf", sizeBytes: 3 }], ...more });

test("L1: numbers of mails and files, stars and marks are said in the person's language", () => inOtherLanguage(async (store) => {
  const list = new MailMessageList(store), pane = new MailDetailPane(store), one = mail("a");
  store.setState({ accounts: [{ accountId: "x" }], messages: [one], selectedMessage: one, selectedMessageId: "a", threadMessages: [mail("b"), one] });
  assert.match(pane.container.innerHTML, /~Messages: 2/u);
  assert.match(pane.container.innerHTML, /~Attachments: 2/u);
  assert.match(pane.container.innerHTML, /~(?:Expand|Collapse) all/u);
  assert.match(pane.container.innerHTML, /title="~Star"/u);
  assert.match(list.container.querySelector("#messages-scroll-area").innerHTML, /title="~Mark as Read"/u);
  for (const w of ["Unread", "Starred", "Files"]) assert.match(list.container.innerHTML, new RegExp(`data-i18n="${w}"`, "u"));
}));

test("L1: the line above a quoted mail is in the writer's language, and its name is text", () => inOtherLanguage(async (store) => {
  await store.openReplyComposer(mail("a", { from: { name: "<b>Ada</b>", address: "ada@example.test" } }));
  const html = store.getState().composer.draft.bodyHtml;
  assert.match(html, /~On .*&lt;b&gt;Ada&lt;\/b&gt; &lt;ada@example\.test&gt; wrote:/u);
  assert.doesNotMatch(html, /<b>Ada/u);
}));

test("L1: every text Mail translates is there in all five languages", async () => {
  const files = Object.fromEntries(await Promise.all(["en", "es", "ar", "ta", "hi"].map(async (l) => [l, JSON.parse(await read(i18n, `${l}.json`))])));
  const keys = new Set();
  for (const [, text] of await sources()) {
    for (const m of text.matchAll(/(?:\btr|\.t)\(\s*"((?:[^"\\]|\\.)+)"/gu)) keys.add(JSON.parse(`"${m[1]}"`));
    for (const m of text.matchAll(/data-i18n(?:-[\w-]+)?="([^"$]+)"/gu)) keys.add(m[1].replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&"));
  }
  assert.ok(keys.size > 150, String(keys.size));
  for (const [language, words] of Object.entries(files)) assert.deepEqual([...keys].filter((k) => !words[k]), [], language);
});

test("L1: no rule names left or right, so the window mirrors", () => {
  const rules = OsMailApp.styles.split("}").filter((rule) => /(?:^|[\s;{])(?:left|right|(?:margin|padding|border)-(?:left|right))\s*:|text-align:\s*(?:left|right)/u.test(rule));
  // The two that name both sides alike are the same in every direction.
  assert.deepEqual(rules.filter((rule) => (/\bleft:\s*([^;]+);/u.exec(rule)?.[1] ?? "l") !== (/\bright:\s*([^;]+);/u.exec(rule)?.[1] ?? "r")), []);
});

test("L1: pulling a handle moves the edge under the pointer, in both directions", () => {
  const before = [globalThis.document, globalThis.window, globalThis.localStorage, globalThis.getComputedStyle];
  try {
    for (const [direction, width] of [["ltr", 300], ["rtl", 200]]) {
      const on = new Map();
      globalThis.document = { body: { style: {} } }; globalThis.localStorage = { setItem() {} };
      globalThis.window = { addEventListener: (n, f) => on.set(n, f), removeEventListener() {} };
      globalThis.getComputedStyle = () => ({ direction });
      const pane = () => ({ container: { style: {}, getBoundingClientRect: () => ({ width: 250 }) } });
      const app = { sidebar: pane(), messageList: pane() }, handle = new ScreenElement("div");
      OsMailApp.prototype._initResizers.call(app, {}, handle, new ScreenElement("div"));
      handle.fire("mousedown", { clientX: 100 });
      on.get("mousemove")({ clientX: 150 });
      assert.equal(app.sidebar.container.style.width, `${width}px`, direction);
    }
  } finally { [globalThis.document, globalThis.window, globalThis.localStorage, globalThis.getComputedStyle] = before; }
});
