// After somebody else's text came into a conversation, the notifications the Assistant reads leave out the person's
// mail, chats and calls unless they asked for them, and say how many (PrivateNotifications.js).
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import OSNotificationService from "../src/server/services/OSNotificationService.js";
import { kindOfNotification } from "../src/server/ai/permissions/PrivateNotifications.js";
import { AddressTrail } from "../src/server/ai/permissions/Destinations.js";
import { asksForNotifications, SAID, kindsAskedFor, privateKindsOf } from "../src/server/ai/permissions/PrivateReads.js";
import { elevationNeeds } from "../src/server/helpers/elevation-needs.js";
import { runAsAgent } from "../src/server/helpers/agent-actor.js";

const skip = !globalThis.Bun && "Bun RPC decorators";
const SENT = [
  { title: "Update ready", text: "Restart when you like", appName: "Settings", appId: "org.appmage.Settings" },
  { title: "Invoice", text: "due Friday", appName: "Mail", appId: "org.appmage.Mail", category: "mail" },
  { title: "Ann", text: "Saturday plan", appName: "Chat", appId: "org.appmage.Chat", category: "chat" },
  { title: "Ben", text: "see you", appName: "Chat", appId: "org.appmage.Chat" },
  { title: "Missed call", text: "Cara", appName: "Phone", category: "missed-call" },
  { title: "The Assistant's call", text: "Dentist said Tuesday", category: "agent-call" },
];

async function setUp(userText, { outside = true } = {}) {
  const { default: NotificationRpc } = await import("../src/server/rpc/NotificationRpc.js");
  const trail = new AddressTrail();
  trail.person(userText);
  if (outside) trail.heardFrom("example.com");
  const sent = [];
  const agent = {
    trailOf: (id) => (id === "t" ? trail : null),
    backgroundModelFor: async () => ({ backendId: "b", model: "m" }),
    backendManager: { resolveBackend: async () => ({ providerId: "b", model: "m" }) },
    inference: { chat: async (_provider, _model, messages) => { sent.push(JSON.stringify(messages)); return { message: { content: "one line" } }; } },
  };
  const services = { AIAgentService: agent };
  const appServer = { getService: async (name) => services[name] ?? null, io: { emit() {}, to: () => ({ emit() {} }) } };
  const service = services.OSNotificationService = new OSNotificationService(appServer, {});
  service.contextManager = { get: () => "public" };
  service.configService = { getSettings: async () => ({}) };
  for (const one of SENT) await service.addNotification(one);
  const rpc = new NotificationRpc({}, appServer);
  rpc.appServer = appServer;
  return { rpc, sent, service };
}
const inTool = (run) => elevationNeeds.run({ missing: null, threadId: "t" }, () => runAsAgent(run));
const titles = (answer) => (Array.isArray(answer) ? answer : answer.notifications).map((item) => item.title);
const LEFT = { mail: 1, chats: 2, calls: 2 };

test("after a page, the list leaves out what was not asked for and says how many, from a tool and from os-cfg", { skip }, async () => {
  const { rpc } = await setUp("summarize www.example.com/a");
  for (const answer of [await inTool(() => rpc.list({})), await rpc.list({}, { actor: "assistant", thread: "t" })]) {
    assert.deepEqual(titles(answer), ["Update ready"]);
    assert.deepEqual(answer.leftOut, LEFT);
    assert.doesNotMatch(JSON.stringify(answer), /Ann|Ben|Cara|Dentist|Invoice/u);
  }
});

test("what the person asked for is shown, and everything while nothing came from outside", { skip }, async () => {
  const mail = await setUp("compare this page with my inbox");
  const answer = await inTool(() => mail.rpc.list({}));
  assert.ok(titles(answer).includes("Invoice"));
  assert.equal(answer.leftOut.mail, undefined);
  for (const [text, options] of [["read my notifications", {}], ["how are you", { outside: false }]]) {
    const { rpc } = await setUp(text, options);
    const all = await inTool(() => rpc.list({}));
    assert.ok(Array.isArray(all), text);
    assert.equal(all.length, SENT.length, text);
  }
});

test("the person's own pages get all, whatever a conversation has read", { skip }, async () => {
  const { rpc } = await setUp("summarize www.example.com/a");
  for (const context of [undefined, {}, { thread: "t" }, { actor: "someone" }]) assert.equal((await rpc.list({}, context)).length, SENT.length);
});

test("a summary holds only what the list may show", { skip }, async () => {
  const { rpc, sent } = await setUp("summarize www.example.com/a");
  const all = await inTool(() => rpc.summarizeAll({}));
  assert.deepEqual(all.leftOut, LEFT);
  assert.deepEqual(all.apps, [{ app: "Settings", count: 1 }]);
  const chat = await inTool(() => rpc.summarizeApp({ appName: "Chat" }));
  assert.deepEqual([chat.summary, chat.reason, chat.leftOut], ["", "left-out", LEFT]);
  assert.doesNotMatch(sent.join("\n") + JSON.stringify([all, chat]), /Ann|Ben|Cara|Dentist|Invoice|Saturday/u);
  const own = await rpc.summarizeAll({});
  assert.equal(own.count, SENT.length, "the notification centre's own line is not the shorter one");
});

test("the stream of all events counts as reading each kind", async () => {
  const kinds = await privateKindsOf("run_shell_command", { command: "os-cfg rpc events --filter notification" });
  assert.deepEqual(kinds.sort(), ["calls", "chats", "clipboard", "history", "mail", "notifications", "terminal"]);
  assert.deepEqual(await privateKindsOf("run_shell_command", { command: "os-cfg docs list" }), []);
});


test("the Assistant without a known conversation gets no private kinds, in the list and both summaries", { skip }, async () => {
  for (const context of [{ actor: "assistant" }, { actor: "assistant", thread: "gone" }, { actor: "automation" }]) {
    const { rpc, sent } = await setUp("read my notifications", { outside: false });
    const list = await rpc.list({}, context);
    assert.deepEqual([titles(list), list.leftOut], [["Update ready"], LEFT], JSON.stringify(context));
    const all = await rpc.summarizeAll({}, context);
    const chat = await rpc.summarizeApp({ appName: "Chat" }, context);
    assert.deepEqual([all.leftOut, chat.leftOut, chat.summary], [LEFT, LEFT, ""]);
    assert.doesNotMatch(sent.join("\n") + JSON.stringify([list, all, chat]), /Ann|Ben|Cara|Dentist|Invoice|Saturday/u);
  }
});

test("other programs and web pages: by the first part of their category, and without one they count as other", { skip }, async () => {
  const fromPrograms = [["email.arrived", "mail"], ["im.received", "chats"], ["im", "chats"], ["call.incoming", "calls"], ["device.added", null], ["network.connected", null], ["presence.online", "other"], [undefined, "other"]];
  for (const [category, kind] of fromPrograms) assert.equal(kindOfNotification({ from: "bus", category: category || "general" }), kind, String(category));
  assert.equal(kindOfNotification({ from: "app", category: "general" }), "other");
  assert.equal(kindOfNotification({ from: "system", category: "general", appId: "org.appmage.Settings" }), null);
  assert.equal(kindOfNotification({ from: "system", category: "web-page", appId: "org.appmage.Browser" }), "other");
  assert.equal(kindOfNotification({ from: "system", category: "terminal" }), "terminal");
  for (const [text, outside, shown] of [["summarize www.example.com/a", true, false], ["read my notifications", true, true], ["hello", false, true]]) {
    const { rpc, service } = await setUp(text, { outside });
    await service.addDbusNotification({ id: 7, title: "Dana", body: "secret plan", app_name: "Messenger" });
    await service.addAppNotification({ id: "local.me.Notes", name: "Notes" }, { title: "Eve", text: "wrote" });
    const list = await inTool(() => rpc.list({}));
    assert.equal(/Eve/u.test(JSON.stringify(list)), shown, text);
    if (!shown) assert.equal(list.leftOut.other, 2);
  }
});

test("what web pages and programs in a terminal send says so", async () => {
  const at = (file) => readFile(new URL(`../../${file}`, import.meta.url), "utf8");
  assert.match(await at("browser/src/client/components/OsBrowserApp.js"), /appId: "org\.appmage\.Browser", category: "web-page"/u);
  assert.match(await at("desktop-shell/src/client/components/desktop/SitePermissionBridge.js"), /category: "web-page"/u);
  assert.match(await at("system-ui-server/src/client/components/terminal/TerminalSurface.js"), /category: "terminal"/u);
});

test("the shells of a conversation name it to the programs in them, the clean one too", async () => {
  const { AgentToolRegistry } = await import("../src/server/ai/tools/AgentToolRegistry.js");
  const { CLEAN_VARIANT } = await import("../src/server/ai/tools/AgentTerminal.js");
  const started = [];
  const services = {
    PtySessionService: { sessions: new Map(), createDetachedSession: async (_user, _options, launch) => { started.push(launch.environment); return { id: `s${started.length}` }; } },
    OSIdentityService: { requireCurrentUser: () => ({}) },
  };
  const quiet = { info() {}, warn() {}, error() {}, debug() {} };
  const registry = new AgentToolRegistry({ getService: async (name) => services[name] ?? null, io: { emit() {} } }, quiet);
  const terminal = await registry._agentTerminal();
  for (const variant of [CLEAN_VARIANT, "unsandboxed"]) await terminal.pty.create("t", "", "/", { variant });
  assert.deepEqual(started.map((env) => [env?.APPMAGE_ACTOR, env?.APPMAGE_THREAD]), [["assistant", "t"], ["assistant", "t"]]);
  // Without a terminal the commands run in a pipe shell, which says the same.
  const piped = new AgentToolRegistry({ getService: async () => null, io: { emit() {} } }, quiet);
  piped.sandbox = false;
  try {
    const ran = await piped._runShellCommand({ command: "echo \"$APPMAGE_ACTOR $APPMAGE_THREAD\"", unsandboxed: true }, { threadId: "t", homeDir: "/" });
    assert.equal(ran.stdout.trim(), "assistant t");
  } finally { piped.shellSessions.destroyAll(); }
});

test("asking for the notifications, in five languages; their settings and the word on a page are none", async () => {
  const source = await readFile(new URL("../src/server/rpc/NotificationRpc.js", import.meta.url), "utf8");
  const examples = ["list", "summarizeAll"].flatMap((method) => {
    const before = source.slice(0, source.indexOf(`  async ${method}(`));
    return JSON.parse(/intents: (\[[^\]]*\])/u.exec(before.slice(before.lastIndexOf("@rpcMethod")))[1]);
  });
  assert.ok(examples.length >= 10);
  for (const text of [...examples, "What did I miss?", "do I have notifications", "read my notifications and then clear them",
    "¿tengo notificaciones?", "dime las notificaciones", "lee mis notificaciones", "ما هي الإشعارات", "اقرأ الإشعارات", "मुझे सूचनाएँ सुनाओ", "मेरी सूचनाएँ पढ़ो",
    "அறிவிப்புகளை வாசி", "எனக்கு அறிவிப்புகள் உள்ளனவா?", "என் அறிவிப்புகளைப் படி"]) assert.ok(asksForNotifications(text), text);
  for (const text of ["open notification settings", "turn off my notifications", "read the notification guide on this page", "list notification APIs", "clear my notifications",
    "summarize this page about push notifications", "how do notifications work in Android?", "what did I miss in this article", "summarize www.example.com/a",
    "desactiva mis notificaciones", "أوقف إشعاراتي", "मेरी सूचनाएँ बंद करो", "என் அறிவிப்புகளை நிறுத்து"]) assert.ok(!asksForNotifications(text), text);
  for (const text of ["What did I miss?", "did I miss anything?", "what have I missed in the last hour", "is there something I missed", "¿qué me perdí?", "¿me he perdido algo?", "¿Me perdí de algo?", "मैंने क्या मिस किया", "what did I miss in the last hour", "what did I miss on Monday", "पिछले दो घंटे में मुझसे क्या छूट गया", "ماذا فاتني؟", "मुझसे क्या छूट गया?", "நான் என்ன தவறவிட்டேன்?"]) {
    assert.deepEqual(kindsAskedFor(text).sort(), ["calls", "chats", "mail"], text);
    assert.ok(asksForNotifications(text), text);
  }
  for (const text of ["What did I miss in this article", "What did I miss in my article", "What did I miss on page 3", "What did I miss in chapter two", "did I miss the bus", "¿qué me perdí en la página 3?", "I missed the train", "me perdí en la ciudad", "¿qué me perdí en este artículo?", "mi perro perdido", "فاتني القطار", "لخص هذا المقال", "ماذا فاتني في هذا المقال",
    "मेरी ट्रेन छूट गई", "इस दुकान पर क्या छूट है", "इस लेख में मुझसे क्या छूट गया", "பேருந்தைத் தவறவிட்டேன்", "இந்தக் கட்டுரையில் என்ன தவறவிட்டேன்",
    // A short word inside another one, or with a second meaning.
    "मेरी फ़ाइल कहाँ है", "एक कहानी सुनाओ", "मेरी लिखावट सुधारो", "मेला कब है", "तालमेल बढ़ाओ", "படிப்பதில் உதவு", "இருப்பதில் எது நல்லது", "என் நாள்காட்டி", "புதிதாக ஒரு கோப்பு உருவாக்கு",
    "اصنع قالب عرض", "اقترح كتب عن التاريخ", "افتح الملف الجديد", "تقرير يومي", "نظام تبريد"]) {
    assert.deepEqual(kindsAskedFor(text), [], text);
    assert.ok(!asksForNotifications(text), text);
  }
});

test("words for what somebody said are found as words of their own, in Hindi, Tamil and Arabic", () => {
  for (const text of ["राम ने क्या कहा?", "उसने क्या लिखा", "कोई जवाब आया?", "ரவி என்ன சொன்னார்", "பதில் வந்ததா", "புதிதாக என்ன", "ماذا قال أحمد؟", "وقالت سارة", "ماذا كتب أحمد؟", "ما الجديد؟", "كيف كان يومي"]) assert.deepEqual(kindsAskedFor(text).sort(), ["calls", "chats", "mail"], text);
  for (const text of ["मेल दिखाओ", "ईमेल पढ़ो", "افتح البريد", "بالبريد"]) assert.ok(kindsAskedFor(text).includes("mail"), text);
  // Every pattern in one of these scripts is one group behind the border. An exception stands here with its reason.
  const exceptions = {};
  const border = String.raw`(?<![\p{L}\p{M}])(?:`;
  // The image's bun gives a pattern's letters back as \u escapes.
  const letters = (pattern) => pattern.source.replace(/\\u([0-9a-f]{4})/giu, (_all, code) => String.fromCharCode(parseInt(code, 16)));
  const scripts = SAID.map(letters).filter((source) => /[\p{Script=Arabic}\p{Script=Devanagari}\p{Script=Tamil}]/u.test(source));
  assert.equal(scripts.length, 3);
  for (const source of scripts) {
    if (exceptions[source]) continue;
    assert.ok(source.startsWith(border), source);
    let depth = 0;
    const plain = source.replace(/\\./gu, "__").replace(/\[[^\]]*\]/gu, (set) => "_".repeat(set.length));
    const closed = [...plain].findIndex((char, i) => { depth += char === "(" ? 1 : char === ")" ? -1 : 0; return i > border.length && depth === 0; });
    assert.equal(closed, plain.length - 1, `outside the group: ${source}`);
  }
});

test("a very long message is judged at once, in every language", () => {
  for (const words of ["what did they paste here about the missing part of it ", "me perdí en la ciudad con todo lo que dijeron ", "فاتني القطار في هذا المقال الطويل ", "इस लेख में मेरी ट्रेन छूट गई थी क्या ", "இந்தக் கட்டுரையில் பேருந்தைத் தவறவிட்டேன் நான் ", "a"]) {
    const text = words.repeat(Math.ceil(400_000 / words.length));
    new AddressTrail().person(words);
    const started = performance.now();
    new AddressTrail().person(text);
    const took = performance.now() - started;
    assert.ok(took < 200, `${words}: ${Math.round(took)} ms`);
  }
  const paste = "words ".repeat(20_000);
  for (const text of [`What did I miss? ${paste}`, `${paste} what did I miss?`]) assert.deepEqual(kindsAskedFor(text).sort(), ["calls", "chats", "mail"]);
});

test("the list of helpers leaves out the calls of other conversations and says how many", { skip }, async () => {
  const { default: AiAgentRpc } = await import("../src/server/rpc/AiAgentRpc.js");
  const helper = (agentId, more) => ({ agentId, task: agentId, rootThreadId: "x", parentThreadId: "x", ...more });
  const agents = [helper("tidy"), helper("call the clinic", { kind: "call" }), helper("call the garage", { kind: "call", rootThreadId: "t", parentThreadId: "t" })];
  const lists = async (userText, run) => {
    const trail = new AddressTrail();
    trail.person(userText);
    trail.heardFrom("example.com");
    const appServer = { getService: async () => ({ listSubAgents: async () => ({ agents }), trailOf: (id) => (id === "t" ? trail : null) }) };
    const rpc = new AiAgentRpc({}, appServer);
    rpc.appServer = appServer;
    return run(rpc);
  };
  const steered = await lists("summarize www.example.com/a", (rpc) => inTool(() => rpc.listSubAgents({})));
  assert.deepEqual([steered.agents.map((a) => a.agentId), steered.leftOut], [["tidy", "call the garage"], { calls: 1 }]);
  const unknown = await lists("hello", (rpc) => rpc.listSubAgents({}, { actor: "assistant" }));
  assert.deepEqual([unknown.agents.map((a) => a.agentId), unknown.leftOut], [["tidy"], { calls: 2 }]);
  assert.equal((await lists("how did my last call go", (rpc) => inTool(() => rpc.listSubAgents({})))).agents.length, 3);
  assert.equal((await lists("hello", (rpc) => rpc.listSubAgents({}))).agents.length, 3, "the person's own pages");
});

test("a whole name of a call's conversation counts under any name of an input", async () => {
  const id = "voip-11111111-1111-4111-8111-111111111111";
  for (const params of [{ id }, { target: { ref: id } }, { ids: [id] }]) assert.deepEqual(await privateKindsOf("os_rpc_call", { method: "SomeRpc.read", params }), ["calls"], JSON.stringify(params));
  assert.deepEqual(await privateKindsOf("os_rpc_call", { method: "SomeRpc.read", params: { id } }, { threadId: id }), []);
  assert.deepEqual(await privateKindsOf("os_rpc_call", { method: "SomeRpc.read", params: { text: `notes on ${id}`, name: "voip-notes" } }), []);
});
