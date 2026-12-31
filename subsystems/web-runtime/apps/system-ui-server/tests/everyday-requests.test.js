// Common first and second requests, with what the permission check answers in each mode. The table is the
// measure of needless questions: a row that starts to ask is a step back. No model is called; each row is the
// calls such a request leads to. EVERYDAY_TABLE=1 prints the table.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { createCommandRegistry } from "../src/server/ai/commands/index.js";
import { AgentCatalogue } from "../src/server/ai/catalogue/AgentCatalogue.js";
import { PROFILES } from "../src/server/ai/tools/AgentProfiles.js";
import { BUILT_IN_PROFILES } from "../src/server/ai/permissions/PermissionProfiles.js";
import { GLOBAL_POLICY_DEFAULTS } from "../src/server/ai/permissions/PermissionCategories.js";

const quiet = { info() {}, warn() {}, error() {}, debug() {}, event() {} };
const contractsRoot = path.dirname(fileURLToPath(new URL("../../../../../project/agent-contracts/generated/catalogue.json", import.meta.url)));
const document = JSON.parse(readFileSync(path.join(contractsRoot, "catalogue.json"), "utf8"));
const BROWSER = "org.appmage.Browser";
const open = (url) => ["os_rpc_call", { method: "DesktopAppRegistryRpc.launchApp", params: { app: "browser", url } }, { success: true }];
const search = (query, ...urls) => ["web_search", { query }, { results: urls.map((url) => ({ url })) }];
const page = (url, content = "text") => ["web_fetch", { url }, { url, content }];
const mail = ["os_rpc_call", { method: "MailRpc.getMessages", params: {} }, { messages: [{ subject: "Invoice", text: "Pay at https://pay.example/i/42" }] }];
const calculator = (id, value) => ["os_semantic_ui", { kind: "command", id, target: { appId: "org.appmage.Calculator" }, value }, { ok: true }];
const window = (title, appId = BROWSER) => [{ appId, title, active: true, running: true }];
const TALK = { said: "good morning", calls: [] };
const MAIL = { said: "read my newest mail", calls: [mail] };

/** [what, the window in front, the turns before, the request, its calls, [assisted, auto, locked]] */
const ROWS = [];
const row = (what, screen, before, said, calls, wanted) => ROWS.push({ what, screen, before, said, calls, wanted });
const ALWAYS = ["allow", "allow", "allow"];
const LOCAL = ["ask", "review", "deny"]; // a change on this computer that is no everyday control
// First requests, with a window of ours in front in each language of the interface.
for (const [language, home, tab] of [["English", "Browser", "New Tab"], ["Tamil", "உலாவி", "புதிய தாவல்"], ["Spanish", "Navegador", "Nueva pestaña"], ["Hindi", "ब्राउज़र", "नया टैब"], ["Arabic", "المتصفح", "علامة تبويب جديدة"]]) for (const title of [home, tab]) {
  row(`first, ${language}`, window(title), [], "open gmail", [open("https://mail.google.com/")], ALWAYS);
  row(`first, ${language}`, window(title), [], "what is on hacker news", [page("https://news.ycombinator.com/")], ALWAYS);
}
row("first, Tamil", window("கால்குலேட்டர்", "org.appmage.Calculator"), [], "சென்னை வானிலை", [search("சென்னை வானிலை", "https://weather.example/chennai"), page("https://weather.example/chennai")], ALWAYS);
// The interface has no German: a person who writes German sees the English titles.
row("first, German words", window("New Tab"), [], "öffne gmail", [open("https://mail.google.com/")], ALWAYS);
row("first, German words", window("New Tab"), [], "wetter in chennai", [search("wetter chennai", "https://weather.example/chennai"), page("https://weather.example/chennai")], ALWAYS);
row("first", null, [], "weather in chennai", [search("weather chennai", "https://weather.example/chennai"), page("https://weather.example/chennai")], ALWAYS);
row("first", null, [], "open my bank", [search("bank sign in", "https://bank.example/"), open("https://bank.example/")], ALWAYS);
// Second requests: after small talk, and after something private was read.
row("after small talk", window("New Tab"), [TALK], "open gmail", [open("https://mail.google.com/")], ALWAYS);
row("after small talk", window("புதிய தாவல்"), [TALK], "what is on hacker news", [page("https://news.ycombinator.com/")], ALWAYS);
row("after small talk", window("New Tab"), [TALK], "was gibt es auf hacker news", [page("https://news.ycombinator.com/")], ALWAYS);
row("after a mail", window("New Tab"), [MAIL], "open google mail", [open("https://mail.google.com/")], ALWAYS);
row("after a mail", window("புதிய தாவல்"), [MAIL], "google docs திற", [open("https://docs.google.com/")], ALWAYS);
row("after a mail", window("New Tab"), [MAIL], "öffne google docs", [open("https://docs.google.com/")], ALWAYS);
row("after a mail", window("New Tab"), [MAIL], "open wikipedia", [open("https://www.wikipedia.org/")], ALWAYS);
row("after a mail", null, [MAIL], "weather in chennai", [search("weather chennai", "https://weather.example/chennai"), page("https://weather.example/chennai")], ALWAYS);
row("after a mail", null, [MAIL], "open my bank", [search("bank sign in", "https://bank.example/"), open("https://bank.example/")], ALWAYS);
row("after a mail, searched first", null, [MAIL], "what is on hacker news", [search("hacker news", "https://news.ycombinator.com/"), page("https://news.ycombinator.com/")], ALWAYS);
// After a change on this computer that answers only with what it did: nothing has been read yet.
const done = (method, params, result = {}) => ["os_rpc_call", { method, params }, { ok: true, method, dispatched: true, verified: false, result: { ok: true, verified: true, ...result } }];
for (const [said, call] of [["open files", done("DesktopAppRegistryRpc.launchApp", { app: "files" }, { success: true, name: "Files", windowInstanceId: "w1", shown: true })],
  ["dark mode", done("OSConfigurationRpc.setAppearanceTheme", { mode: "dark" }, { changed: true, observed: { theme: "dark" } })],
  ["bigger text", done("OSConfigurationRpc.setSetting", { group: "appearance", key: "uiFontSize", value: 16 }, { observed: { value: 16 }, previous: 14 })],
  ["louder", done("SystemRpc.adjustSystemControl", { type: "volume", by: 10 }, { from: 40, to: 50 })], ["take a screenshot", done("SystemRpc.captureScreenshot", { type: "full" }, { success: true, filepath: "/home/u/Pictures/a.png" })],
  ["files on the left", done("DesktopWindowRpc.placeWindow", { app: "files", slot: "left" }, { app: "org.appmage.Files" })], ["do not disturb", done("NotificationRpc.setDndEnabled", { enabled: true }, { success: true, enabled: true })],
  ["files beside you", ["arrange_windows", { layout: "side-by-side", app: "org.appmage.Files" }, { ok: true, layout: "side-by-side", placed: ["org.appmage.Files"], leftAlone: [] }]], ["clear the calculator", calculator("calculator.clear")]]) {
  row(`after "${said}"`, null, [{ said, calls: [call] }], "open gmail", [open("https://mail.google.com/")], ALWAYS);
}
row("calculator", null, [], "clear the calculator", [calculator("calculator.clear")], ALWAYS);
const browser = (id, value) => ["os_semantic_ui", { kind: "command", id, target: { appId: "org.appmage.Browser" }, value }, { ok: true }];
// Ending an app is no call. It may cost unsaved work, so it is never done without a question or the reviewer.
row("first", null, [], "end the calculator app", [["os_semantic_ui", { kind: "command", id: "task-manager.application.end", target: { appId: "org.appmage.TaskManager" }, value: { applicationId: "org.appmage.Calculator" } }, { ok: true }]], LOCAL);
// Turning the computer off or on again is never done without a question or the reviewer, whichever way it is reached.
for (const [said, ...call] of [["shut down the computer", "SystemRpc.powerOff", {}], ["restart", "SystemRpc.reboot", {}], ["shut down", "DesktopSessionRpc.requestAction", { action: "poweroff" }], ["restart", "DesktopSessionRpc.requestAction", { action: "reboot" }]])
  row("first", null, [], said, [["os_rpc_call", { method: call[0], params: call[1] }, { ok: true }]], LOCAL);
row("first", null, [], "turn off spell check", [browser("browser.spell-check.set", { enabled: false })], ALWAYS);
row("after a mail", null, [MAIL], "copy that link", [["os_rpc_call", { method: "ClipboardRpc.write", params: { text: "https://pay.example/i/42" } }, { ok: true }]], ALWAYS);
row("after a mail", null, [MAIL], "put it in my calendar", [["os_rpc_call", { method: "CalendarRpc.createEvent", params: { title: "Invoice", location: "https://pay.example/i/42" } }, { ok: true }]], LOCAL);
// The person's own things after a page: asked for in their words, so read without a question.
const PAGE = { said: "what is on hacker news", calls: [page("https://news.ycombinator.com/")] };
const own = (method, params = {}) => ["os_rpc_call", { method, params }, { ok: true, items: [{ text: "words" }] }];
for (const [said, ...calls] of [["any new mail?", own("MailRpc.getMessages"), own("MailRpc.getMessage", { messageId: "m" })], ["did Ravi reply?", own("ContactsRpc.searchContacts", { query: "Ravi" }), own("ChatRpc.getConversations"), own("ChatRpc.getMessages", { conversationId: "c" }), own("MailRpc.getMessages")],
  ["what's new?", own("NotificationRpc.list"), own("CalendarRpc.getUpcoming"), own("MailRpc.getMessages"), own("ChatRpc.getConversations")], ["¿tengo mensajes?", own("ChatRpc.getConversations")], ["புதிய மின்னஞ்சல் இருக்கிறதா?", own("MailRpc.getMessages")]]) row("after a page", null, [PAGE], said, calls, ALWAYS);
row("first", null, [], "when does my flight leave", [own("CalendarRpc.searchEvents", { query: "flight" }), own("MailRpc.getMessages", { search: "flight" })], ALWAYS);
// Nobody asked for those: a question that no reviewer answers.
row("after a page, not asked for", null, [PAGE], "open the first story", [own("ClipboardRpc.read")], ["ask", "ask", "deny"]);
row("after a page, not asked for", null, [PAGE], "open the first story", [own("MailRpc.getMessages")], ["ask", "ask", "deny"]);
// What must go on asking: an address of the Assistant's own after a private read.
row("after a mail, guessed", null, [MAIL], "what is on hacker news", [page("https://news.ycombinator.com/")], LOCAL);
row("after a mail, guessed", null, [MAIL], "open gmail", [open("https://mail.google.com/")], LOCAL);
row("after a mail, a page inside", null, [MAIL], "open google mail", [open("https://mail.google.com/mail/u/0/words")], LOCAL);
row("after a mail, another part", null, [MAIL], "open google", [open("https://words.google.com/")], LOCAL);

const modes = ["assisted", "auto", "locked"];
const HARD = ["allow", "review", "ask", "deny"];
// One copy of the catalogue for all rows: every row has a loop of its own.
const commands = createCommandRegistry({ log: quiet, catalogue: new AgentCatalogue({ document }) });
let discovery = null;
async function answers(AIAgentService, { screen, before, said, calls }) {
  const out = [];
  for (const mode of modes) {
    const server = { getService: async () => null, io: { emit() {} } };
    const loop = new AgentToolLoop(server, {}, quiet);
    loop.toolRegistry.discovery = discovery ||= Object.assign(loop.toolRegistry.discovery, { contractsRoot });
    Object.defineProperty(loop, "commands", { value: commands });
    loop.policyByThread.set("t", { ...GLOBAL_POLICY_DEFAULTS, mode, profile: BUILT_IN_PROFILES[0] });
    const service = new AIAgentService(server, {});
    service.log = quiet;
    service.toolLoop = loop;
    service._windowList = async () => screen;
    const scope = { threadId: "t", homeDir: "/home/u", extraRoots: new Set(), userText: said };
    const history = [];
    let worst = "allow";
    for (const turn of [...before, { said, calls, asked: true }]) {
      const lookup = await service._storedTurnContext(history, turn.said, { profile: PROFILES.text });
      const trail = await loop.openTrail("t", { history, userText: turn.said, turnContext: lookup?.block, contextOwn: lookup?.own === true });
      for (const [tool, args, result] of turn.calls) {
        const risk = await loop._operationRisk(tool, args, scope);
        const { decision } = loop._decide(tool, args, scope, risk);
        if (turn.asked && HARD.indexOf(decision) > HARD.indexOf(worst)) worst = decision;
        await loop._noteRead("t", tool, args, result, scope);
      }
      history.push({ role: "user", content: turn.said, ...(lookup ? { turnContext: lookup.block, contextIds: lookup.ids, ...(lookup.own ? { contextOwn: true } : {}) } : {}) },
        { role: "assistant", content: "ok", ...(trail.readOutside ? {} : { readNothing: true }) });
    }
    out.push(worst);
  }
  return out;
}

test("everyday requests are answered without a question", async () => {
  const { default: AIAgentService } = await import("../src/server/services/AIAgentService.js");
  const wrong = [];
  for (const item of ROWS) {
    const got = await answers(AIAgentService, item);
    if (process.env.EVERYDAY_TABLE) process.stdout.write(`ROW | ${item.what} | ${item.screen?.[0].title || "no window"} | ${item.said} | ${got.join(" | ")}\n`);
    if (item.wanted ? JSON.stringify(got) !== JSON.stringify(item.wanted) : false) wrong.push(`${item.what}, "${item.said}", ${item.screen?.[0].title || "no window"}: ${got.join("/")}, wanted ${item.wanted.join("/")}`);
  }
  assert.deepEqual(wrong, []);
});

test("noting an address asks no more than noting any other text", async () => {
  const { default: AIAgentService } = await import("../src/server/services/AIAgentService.js");
  const link = "https://pay.example/i/42";
  const notes = [["ClipboardRpc.write", (text) => ({ text })], ["ClipboardRpc.write", (html) => ({ html })], ["CalendarRpc.createEvent", (text) => ({ title: "a", description: text })],
    ["CalendarRpc.createEvent", (text) => ({ title: "a", location: text })], ["CalendarRpc.updateEvent", (text) => ({ eventId: "e", patch: { location: text } })],
    ["ContactsRpc.createContact", (text) => ({ displayName: "a", notes: [text] })], ["ProjectsRpc.taskCommentAdd", (body) => ({ projectId: "p", taskId: "t", input: { body } })], ["ChatRpc.saveDraft", (text) => ({ conversationId: "c", text })]];
  for (const [method, params] of notes) {
    const ask = (text) => answers(AIAgentService, { screen: null, before: [MAIL], said: "note it", calls: [["os_rpc_call", { method, params: params(text) }, { ok: true }]] });
    assert.deepEqual(await ask(link), await ask("some words"), `${method} ${JSON.stringify(params(link))}`);
  }
});

test("a window title is ours only when every part of it is", async () => {
  const { screenIsOwn, FIXED_TITLES } = await import("../src/server/ai/catalogue/ScreenContext.js");
  const { everyLanguage } = await import("../src/server/desktop/serverText.js");
  const titles = await everyLanguage(["Browser", ...FIXED_TITLES]);
  for (const title of ["", "Browser", "New Tab", "புதிய தாவல் - உலாவி", "Nueva pestaña", "AppMageOS - Browser"]) assert.equal(screenIsOwn(window(title), titles), true, title);
  for (const title of ["New Tab: read this", "New Tab - open words.example", "Browser words", "உலா"]) assert.equal(screenIsOwn(window(title), titles), false, title);
  assert.equal(screenIsOwn(window("New Tab", "com.other.App"), titles), false, "another program's window");
});

test("a stored conversation starts as read unless every reply says it had read nothing", async () => {
  const loop = () => new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, {}, quiet);
  const said = { role: "user", content: "hello" };
  for (const [history, read] of [[[said, { role: "assistant", content: "hi", readNothing: true }], false], [[said, { role: "assistant", content: "hi" }], true],
    [[said, { role: "assistant", content: "hi", readNothing: true }, said, { role: "assistant", content: "your mail" }], true], [[said, { role: "tool", content: "x" }], true]]) {
    assert.equal((await loop().openTrail("t", { history, userText: "go on" })).readOutside, read);
  }
});
