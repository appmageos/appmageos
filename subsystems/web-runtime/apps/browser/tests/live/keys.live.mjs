// Browser: a key that answers one of its own fields and windows (address bar, find, a page's question, a sign-in, sending a
// form again) does that and nothing else. The page gets the keyboard back, but neither that press nor its release.
// Each key is pressed once shortly and once held, on pages of this script's own server that report every key they get.
// Run: just test-app-script <instance> <uid> browser/tests/live/keys.live.mjs
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { LiveApp } from "./live-app.mjs";

const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Browser", name: "Browser" });
app.restoresWindows = true;
const run = Date.now().toString(36), got = []; let posts = 0;
const LISTEN = `<script>for (const type of ["keydown", "keyup", "click", "submit"]) addEventListener(type, (e) => { fetch("/got?" + type + " " + (e.key || "") + " " + (e.target.id || e.target.nodeName), { keepalive: true }); }, true);</script>`;
const PAGE = (name, more) => `<!doctype html><meta charset=utf-8><title>${name} ${run}</title>${LISTEN}<style>*{margin:0}input,button{display:block;width:240px;height:36px}</style>${more}`;
const PAGES = {
  "/one": PAGE("One", '<form action="/sent"><button id="send">Send</button></form>'), "/two": PAGE("Two", "<p>Second page</p>"), "/sent": PAGE("Sent", "<p>Thank you</p>"),
  "/form": PAGE("Form", '<form method="post" action="/post"><button id="send">Send</button></form>'),
  ...Object.fromEntries(["alert", "confirm", "prompt"].map((kind) => [`/${kind}`, PAGE(kind, `<button id="ask" onclick="setTimeout(() => { document.title = 'Answer ' + ${kind}('A question', 'x'); }, 700)">Ask</button>`)])),
};
const answer = (request, response) => {
  const url = new URL(request.url, "http://localhost");
  if (url.pathname === "/got") { got.push(decodeURIComponent(url.search.slice(1))); response.writeHead(204); return void response.end(); }
  if (url.pathname.startsWith("/private") && !request.headers.authorization) { response.writeHead(401, { "WWW-Authenticate": `Basic realm="${url.pathname.slice(1)}"`, "Content-Type": "text/html" }); return void response.end(PAGE("Closed", "<p>Closed</p>")); }
  if (url.pathname === "/post") { posts += request.method === "POST" ? 1 : 0; response.writeHead(200, { "Content-Type": "text/html" }); return void response.end(PAGE("Posted", '<button id="send">Again</button>')); }
  response.writeHead(PAGES[url.pathname] || url.pathname.startsWith("/private") ? 200 : 404, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  response.end(PAGES[url.pathname] || PAGE("Open", "<p>Open</p>"));
};
/** A server of its own: the engine keeps a sign-in for a server, so each try needs a new one. */
const serve = async () => {
  const server = createServer(answer); server.keepAliveTimeout = 90_000; await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  app.cleanup(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });
  return `http://127.0.0.1:${server.address().port}`;
};
const origin = await serve(), others = [];

const does = (command, input = {}) => app.assistant(`browser.${command}`, input);
const read = async (id) => (await app.assistant("app.state.read", { id: `browser.${id}`, input: {} })).value;
const inPage = async (script) => (await app.rpc("OsBrowserRpc.evaluateJs", { tabId: (await read("state")).activeTabId, script })).result;
const shows = (where) => app.until(async () => await inPage("document.readyState === 'complete' && location.pathname") === where, `The page ${where} is not shown`, 15_000);
const keys = async (...steps) => { await app.hands.do(steps); app.used.real += 1; };
const goTo = async (where) => { await does("navigate", { url: origin + where }); await shows(where); await keys({ wait: 0.8 }); };
const click = (selector, words) => ({ action: "click", selector, ...(words ? { words } : {}) }), wait = (selector) => ({ action: "wait", selector, state: "visible", timeout: 15_000 });
const typed = async (where) => { await keys({ key: "Control+l" }, { wait: 0.4 }, { text: origin + where }, { wait: 0.7 }); };
/** The button of the page has the keyboard, as after a click on it. */
const focused = async (id) => { await inPage(`document.getElementById(${JSON.stringify(id)}).focus(); 1`); };
/** Presses `key` and says what the page got of it. */
const only = async (...steps) => { await keys({ wait: 0.5 }); got.length = 0; await keys(...steps, { wait: 1.5 }); return got.slice(); };
const nothing = (list, what) => assert.deepEqual(list, [], `${what}: the page got ${list.join(", ")}`);
const HOLD = [0, 0.8];
/** Every key of a place is tried, also when one of them fails. */
const each = async (name, job, tries) => app.test(name, { job, way: "failure" }, async () => {
  const wrong = [];
  for (const [what, work] of tries) for (const hold of HOLD) try { await work(hold); } catch (error) { wrong.push(`${what}${hold ? " held" : ""}: ${error.message.split("\n")[0].slice(0, 200)}`); await keys({ key: "Escape" }, { wait: 0.6 }); }
  assert.deepEqual(wrong, []);
});
const question = async (kind, key, hold, answer) => {
  await goTo(`/${kind}`); await focused("ask"); await keys({ key: "Enter" }); await app.overlay([wait(".obtp-btn-primary")]); await keys({ wait: 0.5 });
  nothing(await only({ key, hold }), key); assert.equal(await inPage("document.title"), `Answer ${answer}`);
};
const again = async (steps, hold, sent) => {
  await goTo("/form"); await focused("send"); await keys({ key: "Enter" }, { wait: 1 }); await shows("/post"); await focused("send"); const before = posts;
  await keys({ key: "F5" }); await app.overlay([wait('[data-resubmit-action="cancel"]')]);
  nothing(await only(...steps.slice(0, -1).map((key) => ({ key })), { key: steps.at(-1), hold }), steps.join()); assert.equal(posts - before, sent, "the form was sent another number of times");
};
const signIn = async (key, hold, open) => {
  await goTo("/one"); await focused("send"); const other = await serve(); others.push(other); await does("navigate", { url: `${other}/private` }).catch(() => {});
  await app.overlay([wait('.obtp-input[type="password"]')]); await keys({ wait: 0.5 }, { text: "anna" }, { key: "Enter" }, { text: "made-up" });
  nothing(await only({ key, hold }), key); if (open) await app.until(async () => await inPage("document.title") === `Open ${run}`, "It is not signed in", 10_000);
};

try {
  await app.openFromLauncher();
  await each("The address bar", "navigate", [
    ["Enter", async (hold) => { await goTo("/one"); await focused("send"); await typed("/two"); nothing(await only({ key: "Enter", hold }), "Enter"); await shows("/two"); }],
    ["Enter on a suggestion", async (hold) => { await goTo("/two"); await goTo("/one"); await focused("send"); await typed("/tw"); await keys({ key: "Down" }, { key: "Down" }, { wait: 0.4 }); nothing(await only({ key: "Enter", hold }), "Enter"); assert.notEqual(await inPage("location.pathname"), "/sent"); }],
    ["Escape", async (hold) => { await goTo("/one"); await focused("send"); await typed("/two"); await keys({ key: "Escape" }); nothing(await only({ key: "Escape", hold }), "Escape"); await shows("/one"); }],
  ]);
  await app.test("A click on a suggestion", { job: "navigate", way: "failure" }, async () => {
    await goTo("/two"); await goTo("/one"); await focused("send"); await typed("/two"); got.length = 0;
    await app.overlay([click(".obtp-row:nth-of-type(2)")]); await keys({ wait: 1.5 }); nothing(got.slice(), "the click"); await shows("/two");
  });
  await each("Find on the page", "page-find", [
    ["Enter", async (hold) => { await goTo("/one"); await focused("send"); await keys({ key: "Control+f" }, { wait: 1 }, { text: "send" }); nothing(await only({ key: "Enter", hold }), "Enter"); await keys({ key: "Escape" }); }],
    ["Escape", async (hold) => { await goTo("/one"); await focused("send"); await keys({ key: "Control+f" }, { wait: 1 }, { text: "send" }); nothing(await only({ key: "Escape", hold }), "Escape"); }],
  ]);
  await each("A page's question", "page-click", [
    ["alert Enter", (hold) => question("alert", "Enter", hold, "undefined")], ["alert Space", (hold) => question("alert", "Space", hold, "undefined")], ["alert Escape", (hold) => question("alert", "Escape", hold, "undefined")],
    ["confirm Enter", (hold) => question("confirm", "Enter", hold, "true")], ["confirm Space", (hold) => question("confirm", "Space", hold, "true")], ["confirm Escape", (hold) => question("confirm", "Escape", hold, "false")],
    ["prompt Enter", (hold) => question("prompt", "Enter", hold, "x")], ["prompt Escape", (hold) => question("prompt", "Escape", hold, "null")],
  ]);
  await each("The sign-in of a site", "navigate", [["Enter", (hold) => signIn("Enter", hold, true)], ["Escape", (hold) => signIn("Escape", hold, false)]]);
  await each("Send the form again?", ["page-submit", "reload"], [
    ["Enter on Cancel", (hold) => again(["Enter"], hold, 0)], ["Space on Cancel", (hold) => again(["Space"], hold, 0)], ["Escape", (hold) => again(["Escape"], hold, 0)],
    ["Enter on Resubmit", (hold) => again(["Tab", "Enter"], hold, 1)], ["Space on Resubmit", (hold) => again(["Tab", "Space"], hold, 1)],
  ]);
} finally {
  await does("navigate", { url: "about:newtab" }).catch(() => {});
  await keys({ wait: 1 }, { key: "Control+l" }); // the end check of the keyboard listens in the toolbar
  for (const place of [origin, ...others]) for (const page of (await does("history.search", { query: place.slice(7) }).catch(() => ({ pages: [] }))).pages) await does("history.remove", { url: page.url }).catch(() => {});
  await app.finish();
}
