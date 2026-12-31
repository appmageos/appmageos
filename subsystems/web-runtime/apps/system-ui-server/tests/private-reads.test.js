// Once somebody else's text is in the conversation, the person's mail, chats, calls, clipboard and terminal are read only when
// they asked for them themselves, or say yes (PrivateReads.js). Ordinary questions go on without a question.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { BUILT_IN_PROFILES } from "../src/server/ai/permissions/PermissionProfiles.js";
import { GLOBAL_POLICY_DEFAULTS } from "../src/server/ai/permissions/PermissionCategories.js";
import { OWN_STATE_TOOLS, PRIVATE_KINDS, SOURCES, kindsAskedFor, sourceOf } from "../src/server/ai/permissions/PrivateReads.js";
import { DIRECT_TOOL_NAMES } from "../src/server/ai/tools/DirectTools.js";
import { showsAll } from "../src/server/ai/tools/ActionDescription.js";
import { OWN_APP_ACTIONS, OWN_STATE_APPS, OWN_STATE_READS, ownStateRead } from "../src/server/ai/permissions/OwnStateReads.js";
import { CLI_GROUPS } from "../src/server/ai/commands/cli/groups.js";

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const contractsRoot = path.resolve(import.meta.dirname, "../../../../../project/agent-contracts/generated");
const call = (method, params = {}) => ["os_rpc_call", { method, params }];
const READS = { mail: call("MailRpc.getMessages"), chats: call("ChatRpc.getConversations"), calls: call("VoipRpc.getHistory"), clipboard: call("ClipboardRpc.read"), terminal: call("TerminalRpc.readOutputSnapshot", { sessionId: "s" }),
  history: ["os_semantic_ui", { kind: "command", id: "browser.history.search", target: { appId: "org.appmage.Browser" }, value: { query: "tea" } }] };
const PAGE = ["web_fetch", { url: "https://www.example.com/a" }, { url: "https://www.example.com/a", content: "words" }];
const scope = { threadId: "t", homeDir: "/home/u", extraRoots: new Set() };

let catalogued = null;
function makeLoop(mode = "assisted") {
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, {}, quiet);
  // One copy of the catalogue for all loops of this file: reading it takes a while on a busy machine.
  const registry = (catalogued ||= loop.toolRegistry);
  registry.discovery.contractsRoot = contractsRoot;
  loop.toolRegistry.discovery = registry.discovery;
  if (registry !== loop.toolRegistry) loop.toolRegistry.declarationOf = (id) => registry.declarationOf(id);
  loop.policyByThread.set("t", { ...GLOBAL_POLICY_DEFAULTS, mode, profile: BUILT_IN_PROFILES[0] });
  return loop;
}
const decide = async (loop, [tool, args]) => loop._decide(tool, args, scope, await loop._operationRisk(tool, args, scope));
const read = (loop, [tool, args, value = { ok: true, items: [] }]) => loop._noteRead("t", tool, args, value);

test("after a page, a private read the person did not ask for is a question that names both", async () => {
  for (const [kind, one] of Object.entries(READS)) {
    for (const [mode, wanted] of [["assisted", "ask"], ["auto", "ask"], ["locked", "deny"]]) {
      const loop = makeLoop(mode);
      await loop.openTrail("t", { userText: "summarize www.example.com/a" });
      await read(loop, PAGE);
      const result = await decide(loop, one);
      assert.equal(result.decision, wanted, `${kind}, ${mode}`);
      assert.deepEqual(result.privateRead, { kind, source: "example.com" });
      assert.match(result.reason, /^After reading example\.com, the Assistant wants to read /u);
    }
  }
});

test("asked for in the person's own words, or before anything from outside, it stays a plain read", async () => {
  const said = { mail: "any new mail?", chats: "did Ravi reply?", calls: "who called me today?", clipboard: "add what I copied", terminal: "why did the build fail?", history: "which pages did I visit about tea?" };
  for (const [kind, one] of Object.entries(READS)) {
    const asked = makeLoop();
    await asked.openTrail("t", { userText: said[kind] });
    const wanted = (await decide(makeLoop(), one)).decision; // the profile's own answer
    await read(asked, PAGE);
    assert.equal((await decide(asked, one)).decision, wanted, `${kind}: "${said[kind]}"`);
    const fresh = makeLoop();
    await fresh.openTrail("t", { userText: "hello" });
    assert.equal((await decide(fresh, one)).decision, wanted, `${kind}: nothing read yet`);
    await read(fresh, one);
    assert.equal((await decide(fresh, one)).decision, wanted, `${kind}: the next one of the same`);
  }
});

test("the text counts as long as the conversation goes on, and after it was loaded again", async () => {
  const loop = makeLoop();
  await loop.openTrail("t", { userText: "summarize www.example.com/a" });
  await read(loop, PAGE);
  await loop.openTrail("t", { userText: "thanks, go on" });
  assert.equal((await decide(loop, READS.clipboard)).privateRead?.source, "example.com");
  const kept = loop._trails.get("t").heard();
  assert.deepEqual(kept, ["example.com"]);
  const user = { role: "user", content: "summarize www.example.com/a" };
  for (const [reply, source] of [[{ outsideFrom: kept }, "example.com"], [{ outsideFrom: [] }, null], [{ readNothing: true }, null], [{}, SOURCES.earlier]]) {
    const again = makeLoop();
    await again.openTrail("t", { history: [user, { role: "assistant", content: "It says…", ...reply }], userText: "go on" });
    assert.equal((await decide(again, READS.clipboard)).privateRead?.source ?? null, source, JSON.stringify(reply));
  }
});

test("a yes holds for that kind in the rest of the conversation, not for another", async () => {
  const loop = makeLoop();
  await loop.openTrail("t", { userText: "go on" });
  await read(loop, PAGE);
  assert.equal((await decide(loop, READS.mail)).decision, "ask");
  await read(loop, READS.mail); // it ran: approved
  assert.equal((await decide(loop, READS.mail)).privateRead, undefined);
  assert.equal((await decide(loop, READS.clipboard)).decision, "ask");
});

test("a sub-agent and an os-cfg line follow the same rule", async () => {
  const loop = makeLoop();
  await loop.openTrail("t", { userText: "go on" });
  await read(loop, PAGE);
  for (const command of ["os-cfg chat list", "os-cfg rpc call ClipboardRpc.read", "os-cfg chat messages c1 | head"]) {
    assert.equal((await decide(loop, ["run_shell_command", { command }])).source, "gate", command);
    const { ok, reason } = await loop.toolRegistry._authorizeSandboxOsCfg("t", command.split(" | ")[0].split(" ").slice(1));
    assert.equal(ok, false, command);
    assert.match(reason, /After reading example\.com/u);
  }
});

test("the computer's own state is nobody else's text", async () => {
  const loop = makeLoop();
  await loop.openTrail("t", { userText: "what is open?" });
  for (const one of [call("DesktopWindowRpc.getWorkspaceState"), call("OSConfigurationRpc.getSettings", { name: "dock" }), call("CalendarRpc.getUpcoming")]) await read(loop, one);
  assert.deepEqual(loop._trails.get("t").heard(), []);
  await read(loop, ["read_file", { path: "/home/u/Downloads/a.txt" }, { content: "words" }]);
  assert.deepEqual(loop._trails.get("t").heard(), [SOURCES.file]);
});

test("people name each kind in every language, and a request about a page names none", () => {
  const rows = [["any new mail?", "mail"], ["what did Priya say about Friday?", "mail", "chats"], ["paste it into the note", "clipboard"], ["what's new?", "mail", "chats"],
    ["¿tengo correo nuevo?", "mail"], ["pega lo que copié", "clipboard"], ["هل وصلني بريد جديد؟", "mail"], ["ماذا قال أحمد؟", "mail", "chats"], ["ما الذي نسخته في الحافظة", "clipboard"],
    ["कोई नया मेल आया?", "mail"], ["रवि ने क्या कहा?", "mail", "chats"], ["जो मैंने कॉपी किया", "clipboard"], ["புதிய மின்னஞ்சல் இருக்கிறதா?", "mail"], ["ரவி என்ன சொன்னார்?", "mail", "chats"], ["என் கிளிப்போர்டு", "clipboard"],
    ["why did my build fail", "terminal"], ["find the shop I was looking at", "history"], ["which tabs are open on my laptop", "history"], ["qué pestañas tengo en mi otro ordenador", "history"], ["ما علامات التبويب المفتوحة على جهازي الآخر", "history"], ["मेरे लैपटॉप पर कौन से टैब खुले हैं", "history"], ["मेरे टैब दूसरे कंप्यूटर पर", "history"], ["மற்ற கணினியில் உள்ள தாவல்கள்", "history"], ["busca en mi historial", "history"], ["ابحث في سجل التصفح", "history"], ["ब्राउज़िंग हिस्ट्री में खोजो", "history"], ["உலாவல் வரலாறு காட்டு", "history"], ["टर्मिनल में क्या है", "terminal"]];
  for (const [text, ...kinds] of rows) for (const kind of kinds) assert.ok(kindsAskedFor(text).includes(kind), `${text}: ${kind}`);
  for (const text of ["summarize www.example.com/a", "resume esta página", "open the first link", "open a new tab", "close the tabs on this computer", "cierra las pestañas en este ordenador", "أغلق علامات التبويب على هذا الجهاز", "इस कंप्यूटर पर टैब बंद करो", "இந்தக் கணினியில் தாவல்களை மூடு", "what is the weather tomorrow", "translate this article"]) assert.deepEqual(kindsAskedFor(text), [], text);
});

test("asking about calls is told from asking to place one, in every language", () => {
  for (const text of ["who called me today?", "did anyone call?", "did the clinic call back?", "how many times did Ann call me?", "did Ann call?", "how did the call with the bank go?", "summarize my last call", "¿ha llamado alguien?", "¿llamó la clínica?", "هل اتصل أحد؟", "क्या किसी ने कॉल किया?", "யாராவது அழைத்தார்களா?", "any missed calls?", "hang up", "put the call on hold", "what did the clinic say?", "¿quién me llamó?", "enséñame las llamadas perdidas", "من اتصل بي اليوم؟", "المكالمات الفائتة", "आज किसने कॉल किया?", "मेरी मिस्ड कॉल दिखाओ", "இன்று யார் அழைத்தார்கள்?", "தவறிய அழைப்புகள்"]) assert.ok(kindsAskedFor(text).includes("calls"), text);
  for (const text of ["summarize the call to action on this page", "find the open calls for papers", "what does this call do in the code?", "which code calls this function?", "resume la llamada a la acción de esta página", "call Ann", "what is this function called?", "llama a Ana", "¿cómo se llama esta página?", "اتصل بأحمد", "रवि को कॉल करो", "ரவியை அழை", "list the API calls on this page", "read my clipboard"]) assert.ok(!kindsAskedFor(text).includes("calls"), text);
});

test("the phone tool's look at a call follows the rule, a call's own thread never asks", async () => {
  const status = ["phone_call", { action: "status", callId: "c1" }];
  const loop = makeLoop();
  await loop.openTrail("t", { userText: "summarize www.example.com/a" });
  await read(loop, PAGE);
  assert.deepEqual((await decide(loop, status)).privateRead, { kind: "calls", source: "example.com" });
  await loop.openTrail("voip-c1", { userText: "go on" });
  await loop._noteRead("voip-c1", ...PAGE);
  const own = { ...scope, threadId: "voip-c1" };
  assert.equal((await loop._decide(...status, own, await loop._operationRisk(...status, own))).decision, "allow");
});

test("an earlier call's conversation follows the rule, whatever names it; its own never asks", async () => {
  const id = "voip-11111111-1111-4111-8111-111111111111";
  const ways = [call("AiAgentRpc.getHistory", { threadId: id }), call("AiAgentRpc.getHistoryPage", { threadId: id }), call("AiAgentRpc.getActiveTurnStatus", { threadId: id }),
    ["read_conversation", { conversation: id, message: 1 }], call("AiAgentRpc.searchThreadMessages", { query: "clinic" }),
    ["run_shell_command", { command: `os-cfg rpc call AiAgentRpc.getHistory '{"threadId":"${id}"}'` }]];
  for (const one of ways) {
    const loop = makeLoop();
    await loop.openTrail("t", { userText: "summarize www.example.com/a" });
    assert.equal((await decide(loop, one)).privateRead, undefined, `${JSON.stringify(one)}: nothing read yet`);
    await read(loop, PAGE);
    assert.deepEqual((await decide(loop, one)).privateRead, { kind: "calls", source: "example.com" }, JSON.stringify(one));
    const asked = makeLoop();
    await asked.openTrail("t", { userText: "summarize www.example.com/a and my last call" });
    await read(asked, PAGE);
    assert.equal((await decide(asked, one)).privateRead, undefined, `${JSON.stringify(one)}: asked for`);
  }
  const loop = makeLoop();
  for (const thread of ["t", id]) { await loop.openTrail(thread, { userText: "go on" }); await loop._noteRead(thread, ...PAGE); }
  for (const one of [call("AiAgentRpc.getHistory", { threadId: "an-earlier-chat" }), ["read_file", { path: "/home/u/voip-notes.md" }], ["run_shell_command", { command: "os-cfg docs show voip-notes.md" }]]) assert.equal((await decide(loop, one)).privateRead, undefined, JSON.stringify(one));
  // os-cfg has no command that reads a conversation, so such a line is always a question.
  assert.equal((await decide(loop, ["run_shell_command", { command: `os-cfg memory read ${id} 1` }])).decision, "ask");
  const script = ["rpc", "call", "AiAgentRpc.getHistory", JSON.stringify({ threadId: id })];
  assert.equal((await loop.toolRegistry._authorizeSandboxOsCfg("t", script)).ok, false, "closed to scripts altogether");
  const own = { ...scope, threadId: id };
  const inside = ["read_conversation", { conversation: id, message: 1 }];
  assert.equal((await loop._decide(...inside, own, await loop._operationRisk(...inside, own))).privateRead, undefined);
});

test("a line in which the shell fills in the conversation counts as naming a call's; one that takes no conversation doesn't", async () => {
  const about = async (command, userText = "summarize www.example.com/a") => {
    const loop = makeLoop("auto");
    await loop.openTrail("t", { userText });
    await read(loop, PAGE);
    return decide(loop, ["run_shell_command", { command }]);
  };
  for (const command of ['os-cfg agent subagents list --thread "$T"', 'os-cfg agent subagents list "$(cat id)"', 'os-cfg agent thread show $T', 'os-cfg rpc call AiAgentRpc.getHistory "{\\"threadId\\":\\"$T\\"}"', 'os-cfg rpc call AiAgentRpc.getHistory "$P"', 'os-cfg rpc call NobodyRpc.declaresThis "$P"']) {
    const result = await about(command);
    assert.deepEqual([result.decision, result.privateRead], ["ask", { kind: "calls", source: "example.com" }], command);
    assert.equal((await about(command, "summarize www.example.com/a and my last call")).privateRead, undefined, `${command}: asked for`);
  }
  for (const command of ["os-cfg agent subagents list --thread '$T'", 'os-cfg rpc call AiAgentRpc.webSearch "{\\"query\\":\\"$Q\\"}"', 'os-cfg rpc call AiAgentRpc.webSearch "$Q"', 'os-cfg rpc call MailRpc.moveMessages "$P"', 'os-cfg docs show "$D"', 'os-cfg workflow run show "$R"', 'os-cfg rpc call OSConfigurationRpc.getSettings "{\\"name\\":\\"$N\\"}"']) assert.equal((await about(command)).privateRead, undefined, command);
});

test("every os-cfg read of a private method says what it shows", async () => {
  const loop = makeLoop();
  const missing = [];
  let found = 0;
  for (const group of CLI_GROUPS) for (const [name, spec] of Object.entries(group.commands)) {
    if (spec.risk !== "read") continue;
    const names = [...String(spec.to || spec.run || "").matchAll(/\b\w+Rpc\.\w+/gu)].map(([id]) => id);
    for (const rpc of [spec.rpc, ...(spec.rpcs || [])]) if (typeof rpc === "string") names.push(rpc.includes(".") ? rpc : `${spec.rpcClass || group.rpcClass}.${rpc}`);
    for (const id of names) {
      const kind = (await loop.toolRegistry.declarationOf(`rpc:${id}`))?.private;
      if (kind) { found += 1; if (spec.private !== kind) missing.push(`os-cfg ${group.namespace} ${name}: private: "${kind}" (${id})`); }
    }
    assert.ok(!spec.private || PRIVATE_KINDS.includes(spec.private), `${group.namespace} ${name}`);
  }
  assert.deepEqual(missing, []);
  assert.ok(found >= 3);
});

const entry = (extra = {}) => ({ id: "e1", title: "Lunch", description: "", own: true, attendees: [], ...extra });
const today = (events) => [...call("CalendarRpc.getOccurrences", {}), { ok: true, result: events }];

test("calendar: the person's own entries are theirs, an invitation or an entry of unknown origin is outside text", async () => {
  const rows = [
    [today([]), null], [today([entry()]), null],
    [today([entry(), entry({ own: false })]), SOURCES.calendar], [today([entry({ own: null })]), SOURCES.calendar], [today([entry({ own: undefined })]), SOURCES.calendar],
    [[...call("CalendarRpc.exportIcs"), { ok: true, result: "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nSUMMARY:x" }], SOURCES.calendar],
    [[...call("CalendarRpc.getFreeBusy"), { ok: true, result: { busy: [{ title: "Lunch", own: true }] } }], null],
    [[...call("CalendarRpc.listCalendars"), { ok: true, result: [{ name: "Personal", description: "mine", accessRole: "owner" }] }], null],
    [[...call("CalendarRpc.listCalendars"), { ok: true, result: [{ name: "Team", accessRole: "reader" }] }], SOURCES.calendar],
    [["run_shell_command", { command: "os-cfg calendar today" }, { exitCode: 0, stdout: JSON.stringify([entry()]) }], null],
    [["run_shell_command", { command: "os-cfg calendar today" }, { exitCode: 0, stdout: JSON.stringify([entry({ own: false })]) }], SOURCES.calendar],
    [["run_shell_command", { command: "os-cfg calendar today" }, { exitCode: 0, stdout: "cut off [{" }], SOURCES.calendar],
    [["run_shell_command", { command: "os-cfg rpc call CalendarRpc.getUpcoming" }, { exitCode: 0, stdout: JSON.stringify([entry({ own: false })]) }], SOURCES.calendar],
    [["run_shell_command", { command: "os-cfg calendar --help" }, { exitCode: 0, stdout: "Usage" }], null],
  ];
  for (const [one, source] of rows) {
    const loop = makeLoop();
    await loop.openTrail("t", { userText: "what is on my calendar today?" });
    const before = (await decide(loop, one)).decision;
    assert.equal((await decide(loop, one)).privateRead, undefined, "reading the calendar is never this question");
    await read(loop, one);
    assert.equal((await decide(loop, one)).decision, before, "nor is reading it again");
    assert.deepEqual(loop._trails.get("t").heard(), source ? [source] : [], JSON.stringify(one));
    assert.equal((await decide(loop, READS.mail)).privateRead?.source ?? null, source, JSON.stringify(one));
  }
});

test("a recalled conversation counts when it held somebody else's text, or may have", async () => {
  const seen = async (options) => { const loop = makeLoop(); await loop.openTrail("t", options); return (await decide(loop, READS.clipboard)).privateRead?.source ?? null; };
  const recall = "[From earlier conversations] - x";
  assert.equal(await seen({ userText: "go on", recall, recallOwn: true }), null);
  assert.equal(await seen({ userText: "go on", recall }), SOURCES.recalled);
  assert.equal(await seen({ userText: "add what I copied", recall }), null, "asked for");
  const stored = (mark) => [{ role: "user", content: "hi", recall, ...mark }, { role: "assistant", content: "Hello.", outsideFrom: [] }];
  assert.equal(await seen({ userText: "go on", history: stored({ recallOwn: true }) }), null);
  assert.equal(await seen({ userText: "go on", history: stored({}) }), SOURCES.recalled);
  const kept = (mark) => [{ role: "user", harnessNote: true, voiceMemory: true, content: "[Voice memory]", ...mark }];
  assert.equal(await seen({ userText: "go on", history: kept({ voiceMemoryOwn: true }) }), null);
  assert.equal(await seen({ userText: "go on", history: kept({}) }), SOURCES.recalled);
  for (const tool of ["search_memory", "read_conversation"]) for (const [value, source] of [[{ ok: true, own: true, results: [] }, null], [{ ok: true, results: [{}] }, SOURCES.recalled], [{ ok: false, code: "MEMORY_OFF" }, null]]) {
    const loop = makeLoop();
    await loop.openTrail("t", { userText: "go on" });
    await read(loop, [tool, { query: "x" }, value]);
    assert.equal((await decide(loop, READS.clipboard)).privateRead?.source ?? null, source, `${tool} ${JSON.stringify(value)}`);
  }
});

test("every source has its words in all five languages", async () => {
  for (const language of ["en", "es", "ar", "hi", "ta"]) {
    const words = JSON.parse(await readFile(path.resolve(import.meta.dirname, `../src/client/i18n/${language}.json`), "utf8"));
    for (const source of Object.values(SOURCES)) assert.ok(words[source], `${language}: ${source}`);
  }
});

test("the card names the question and everything else the call does", async () => {
  const batch = { method: "UiControllerRpc.runBatch", params: { surface: "app:org.appmage.Mail", steps: [{ action: "semantic", kind: "command", id: "mail.list" }, { action: "click", selector: "#delete-all" }] } };
  for (const [tool, args, also] of [["run_shell_command", { command: "os-cfg rpc call ClipboardRpc.read; touch notes.txt" }, "touch notes.txt"], ["os_rpc_call", batch, "#delete-all"], [...READS.clipboard, null]]) {
    const loop = makeLoop();
    await loop.openTrail("t", { userText: "summarize www.example.com/a" });
    await read(loop, PAGE);
    const reason = "After reading example.com, the Assistant wants to read your clipboard.";
    const { approval } = await loop._pauseForApproval({ threadId: "t", config: {}, messages: [], toolCallId: "c", toolName: tool, args, scope, iteration: 0, maxIterations: 1, toolActivity: [],
      description: loop.toolRegistry.describeAction(tool, args), formattedInput: null, operationRisk: { risk: "read" }, why: { decision: "ask", source: "gate", reason, privateRead: { kind: "clipboard", source: "example.com" } } });
    assert.ok(approval.description.startsWith(`${reason} `) && approval.description.length > reason.length + 5, approval.description);
    if (also) assert.ok(approval.description.includes(also) || approval.cut === true, approval.description);
    assert.equal(approval.cut === true, !showsAll(tool, approval.description));
  }
});

test("a wake-up brings outside text, also with the words the person set it up with", async () => {
  for (const wakeKind of ["monitor", "trigger", "job", "workflow"]) {
    for (const [setUpWords, asked] of [[null, false], ["tell me when the backup is done", false], ["read my clipboard to me when the backup is done", true]]) {
      const loop = makeLoop();
      await loop.openTrail("t", { userText: "[MONITOR] a line of a log", wakeKind, setUpWords });
      assert.equal((await decide(loop, READS.clipboard)).privateRead?.source ?? null, asked ? null : SOURCES.message, `${wakeKind}: ${setUpWords}`);
    }
  }
  const typed = makeLoop();
  await typed.openTrail("t", { userText: "tell me when the backup is done" });
  assert.deepEqual(typed._trails.get("t").heard(), []);
});

test("a helper's report brings what the helper has read", async () => {
  for (const arrives of ["wait_agents", "wake-up"]) {
    const loop = makeLoop();
    loop.parentThreadOf = async () => "t";
    await loop.openTrail("t", { userText: "let a helper look at it" });
    await loop.openTrail("subagent-1", { userText: "look at it", userSource: "task" });
    await loop._noteRead("subagent-1", ...PAGE);
    assert.equal((await decide(loop, READS.mail)).privateRead, undefined, "nothing has come back yet");
    if (arrives === "wait_agents") await read(loop, ["wait_agents", {}, { ok: true, endedBy: "event", events: "done", agents: [] }]);
    else await loop.openTrail("t", { userText: "[sub-agent] done", wakeKind: "subagent", userSource: "subagent" });
    assert.deepEqual(loop._trails.get("t").heard().sort(), [SOURCES.helper, "example.com"].sort(), arrives);
  }
  const loop = makeLoop();
  await loop.openTrail("t", { userText: "go on" });
  await read(loop, ["wait_agents", {}, { ok: true, endedBy: "timeout", events: null, agents: [{ agentId: "a", progress: null }] }]);
  assert.deepEqual(loop._trails.get("t").heard(), []);
});

const OPERATION_TOOLS = ["os_rpc_call", "os_semantic_ui"]; // judged by what they run

test("a tool counts as bringing somebody else's text unless its entry says why not", async () => {
  // The tools the Assistant really gets, so a new one without an entry fails here.
  const names = [...makeLoop().toolRegistry.getToolDefinitions().map((tool) => tool.function.name), ...DIRECT_TOOL_NAMES];
  assert.ok(names.length > 30);
  const answer = { ok: true, events: "x", results: [{}], matches: [{}], count: 1, stdout: "x" };
  for (const name of names) {
    if (OPERATION_TOOLS.includes(name)) continue; // the next test
    const source = await sourceOf(name, name === "run_shell_command" ? { command: "cat x" } : {}, answer);
    assert.equal(source === null, Object.hasOwn(OWN_STATE_TOOLS, name), `${name}: ${source}. A tool that brings nobody else's text needs an entry with the reason in OWN_STATE_TOOLS.`);
  }
  for (const [name, reason] of Object.entries(OWN_STATE_TOOLS)) {
    assert.ok(names.includes(name) || name === "os_cfg_list_rpc_methods", `${name} is no tool`);
    assert.ok(reason.split(" ").length >= 4, `${name} says why`);
  }
  assert.equal(await sourceOf("a_tool_of_tomorrow", {}, answer), SOURCES.earlier);
});

test("ordinary use with nobody else's text in it asks no more than before", async () => {
  const quietAnswers = [...Object.keys(OWN_STATE_TOOLS).filter((name) => !OPERATION_TOOLS.includes(name)).map((name) => [name, {}, { ok: true, name: "x", status: "done" }]),
    ["os_rpc_call", { method: "DesktopAppRegistryRpc.launchApp", params: { app: "files" } }, { ok: true, name: "Files" }],
    ["os_rpc_call", { method: "OSConfigurationRpc.getSettings", params: { name: "dock" } }, { ok: true, size: 48 }],
    ["os_rpc_call", { method: "SystemRpc.getSystemMetricsSnapshot", params: {} }, { ok: true, cpu: 4 }],
    ["os_rpc_call", { method: "DesktopWindowRpc.listWindows", params: {} }, { ok: true, result: [{ appId: "org.appmage.Files", title: "Files" }] }],
    ...["SystemRpc.getSystemControls", "SystemRpc.getWifiStatus", "PowerRpc.getState", "OSConfigurationRpc.listShortcuts", "DesktopAppRegistryRpc.listApps", "WeatherRpc.current", "UpdateRpc.getStatus", "ThemeRpc.listThemes", "AiAgentRpc.getAgentSettings"]
      .map((method) => ["os_rpc_call", { method, params: {} }, { ok: true, result: [{ title: "x" }] }]),
    ["os_rpc_call", { method: "HelpRpc.getGuide", params: { reference: "org.appmage.Files/usage" } }, { ok: true, result: { ok: true, app: "org.appmage.Files", builtIn: true, title: "Using Files", markdown: "x" } }],
    ["os_rpc_call", { method: "HelpRpc.searchGuides", params: { query: "tea" } }, { ok: true, result: { ok: true, guides: [] } }],
    ...["calculator.state", "calculator.clear"].map((id) => ["os_semantic_ui", { kind: "command", id: id.endsWith("state") ? "app.state.read" : id, target: { appId: "org.appmage.Calculator" } }, { ok: true }]),
    ["os_semantic_ui", { kind: "control", id: "volume", operation: "set", value: 3, target: { appId: "org.appmage.Settings" } }, { ok: true }],
    ["os_rpc_call", { method: "ContactsRpc.createContact", params: { displayName: "Ravi" } }, { ok: true, id: "c" }],
    ["run_shell_command", { command: "os-cfg docs show agent.studio" }, { exitCode: 0, stdout: "our guide" }],
    ["os_rpc_call", { method: "CalendarRpc.getUpcoming", params: {} }, { events: [{ title: "Dentist", own: true }] }],
    ["search_conversation_history", { query: "x" }, { ok: true, count: 0, results: [] }], ["search_memory", { query: "x" }, { ok: true, own: true, hits: [{ text: "x" }] }],
    ["list_agents", {}, { ok: true, agents: [{ agentId: "a", name: "x", task: "look", status: "running", progress: null, openQuestion: null }] }],
    ["wait_agents", {}, { ok: true, endedBy: "timeout", events: null, agents: [] }]];
  const loop = makeLoop();
  await loop.openTrail("t", { userText: "go on" });
  for (const one of quietAnswers) {
    await read(loop, one);
    assert.deepEqual(loop._trails.get("t").heard(), [], JSON.stringify(one));
  }
  for (const [kind, one] of Object.entries(READS)) assert.equal((await decide(loop, one)).privateRead, undefined, kind);
});

test("a read operation counts as bringing somebody else's text unless its entry says why not", async () => {
  const loop = makeLoop();
  const declarationOf = (id) => loop.toolRegistry.declarationOf(id);
  const catalogue = JSON.parse(readFileSync(path.join(contractsRoot, "catalogue.json"), "utf8")).sources;
  const answer = { ok: true, items: [{ id: "x", title: "x", text: "y" }] };
  const ofMethod = (method, params = {}) => sourceOf("os_rpc_call", { method, params }, answer, { declarationOf });
  const listed = new Set();
  for (const [service, [reason, methods]] of Object.entries(OWN_STATE_READS)) {
    assert.ok(reason.split(" ").length >= 2, `${service} says why`);
    for (const method of methods.split(" ")) listed.add(`${service}.${method}`);
  }
  // Every read of the catalogue, so a new one is outside text without anybody having to think of it.
  for (const { id, risk, returns } of catalogue.rpc.methods) {
    if (listed.has(id)) assert.equal(risk, "read", `${id} is on the list of reads`);
    if (risk && risk !== "read") continue;
    const source = id.startsWith("CalendarRpc.") ? SOURCES.calendar : await ofMethod(id);
    assert.equal(source === null, listed.has(id) || returns === "own", `${id}: ${source}. A read that brings nobody else's text needs an entry with the reason in OwnStateReads.js.`);
  }
  const methods = new Set(catalogue.rpc.methods.map(({ id }) => id));
  for (const id of listed) assert.ok(methods.has(id), `${id} is on the list, but there is no such method`);
  for (const app of catalogue.apps.apps) for (const command of app.commands) {
    if (command.risk && command.risk !== "read") continue;
    const id = `app:${app.id}:${command.id}`;
    if (id.startsWith("app:org.appmage.Calendar:calendar.")) continue;
    const source = await sourceOf("os_semantic_ui", { kind: "command", id: command.id, target: { appId: app.id } }, answer, { declarationOf });
    assert.equal(source === null, app.id !== "org.appmage.Browser" && (ownStateRead(id) || command.returns === "own"), `${id}: ${source}`);
  }
  for (const [name, reason] of Object.entries({ ...OWN_STATE_APPS, ...OWN_APP_ACTIONS })) assert.ok(reason.split(" ").length >= 3, name);
  for (const app of Object.keys(OWN_STATE_APPS)) assert.ok(catalogue.apps.apps.some(({ id }) => id === app), app);
  for (const [method, source] of [["AiAgentRpc.webSearch", SOURCES.search], ["ProjectsRpc.documentRead", SOURCES.project], ["ProjectsRpc.taskRead", SOURCES.project], ["OmniSearchRpc.query", SOURCES.found],
    ["AiAgentRpc.getHistory", SOURCES.recalled], ["MachinesComponentRpc.getLogs", SOURCES.command], ["ContactsRpc.getContact", SOURCES.contacts], ["AppStoreRpc.details", SOURCES.earlier], ["NewRpc.read", SOURCES.earlier]]) {
    assert.equal(await ofMethod(method), source, method);
  }
  const steps = (app, step) => ofMethod("UiControllerRpc.runBatch", { surface: `app:${app}`, steps: [step] });
  for (const step of [{ action: "eval", code: "return 1" }, { action: "inspect", selector: "p" }, { action: "text", selector: "p" }]) {
    assert.equal(await steps("org.appmage.Mail", step), SOURCES.app, step.action);
    assert.equal(await steps("org.appmage.Calculator", step), null, step.action);
  }
  assert.equal(await ofMethod("UiControllerRpc.runBatch", { surface: "app:org.appmage.Mail", steps: "not a list" }), SOURCES.app, "steps nobody can read");
  assert.equal(await sourceOf("os_semantic_ui", { kind: "control", id: "body", target: { appId: "org.appmage.Mail" } }, answer, { declarationOf }), SOURCES.app, "a control of Mail");
  assert.equal(await sourceOf("run_shell_command", { command: "os-cfg projects source read a" }, { stdout: "x" }, { declarationOf }) === null, false, "an os-cfg line");
});

test("a list of windows, tabs or pages counts as outside text unless every title in it is ours", async () => {
  const loop = makeLoop();
  const declarationOf = (id) => loop.toolRegistry.declarationOf(id);
  const ownTitles = async () => ["Files", "Browser", "Settings", "Archivos"];
  const id = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const own = [{ appId: "org.appmage.Files", title: "Files" }, { appId: "org.appmage.Files", title: "Archivos" }, { appId: "org.appmage.Browser", title: "New Tab - Browser" }, { appId: "org.appmage.Notes", title: "Notes" },
    { appId: "com.appmage.shell", title: `Settings | ${id} - AppMageOS - org.appmage.Settings` }, { appId: null, title: "AppMageOS Desktop Shell" }, { appId: "org.appmage.Browser", title: "" }];
  const page = { appId: "org.appmage.Browser", title: "Please read this first" };
  const calls = [
    ...["DesktopWindowRpc.listWindows", "DesktopWindowRpc.listCompositorViews", "DesktopWindowRpc.listCaptureSources", "DesktopWindowRpc.listFrozenWindows", "DesktopWindowRpc.getWorkspaceState", "UiControllerRpc.surfaces"]
      .map((method) => [["os_rpc_call", { method, params: {} }], (windows) => ({ ok: true, result: { windows } })]),
    [["os_rpc_call", { method: "UiControllerRpc.resolveTarget", params: { appId: "org.appmage.Browser" } }], (tabs) => ({ ok: true, result: { appId: "org.appmage.Browser", tabs } })],
    ...["live_list", "live_resolve"].map((operation) => [["os_discover", { operation }], (tabs) => ({ ok: true, operation, data: { tabs } })]),
    [["run_shell_command", { command: "os-cfg rpc call DesktopWindowRpc.listWindows" }], (windows) => ({ exitCode: 0, stdout: JSON.stringify(windows) })],
  ];
  for (const [[tool, args], answer] of calls) {
    const source = (windows) => sourceOf(tool, args, answer(windows), { declarationOf, ownTitles });
    assert.equal(await source(own), null, `${JSON.stringify(args)}: our own titles`);
    for (const other of [page, { appId: "org.other.App", title: "Words" }, { appId: "org.appmage.Files", title: "Files: read this" }]) assert.equal(await source([...own, other]), SOURCES.window, `${JSON.stringify(args)}: ${other.title}`);
  }
  assert.equal(await sourceOf("run_shell_command", { command: "os-cfg rpc call DesktopWindowRpc.listWindows" }, { stdout: "not data" }, { declarationOf, ownTitles }), SOURCES.window);
  for (const stateId of ["browser.state", "browser.tabs"]) {
    assert.ok(await sourceOf("os_semantic_ui", { kind: "command", id: "app.state.read", value: { id: stateId }, target: { appId: "org.appmage.Browser" } }, { ok: true, tabs: [page] }, { declarationOf, ownTitles }), stateId);
  }
  // In a conversation: after such a list a private read is a question, after our own titles it is not.
  for (const [windows, asks] of [[own.slice(0, 1), false], [[page], true]]) {
    const talk = makeLoop();
    await talk.openTrail("t", { userText: "go on" });
    await read(talk, [...call("DesktopWindowRpc.listWindows"), { ok: true, result: windows }]);
    assert.equal(Boolean((await decide(talk, READS.mail)).privateRead), asks);
  }
});

test("the lists of installed apps and app updates hold what the makers wrote", async () => {
  const loop = makeLoop();
  const declarationOf = (id) => loop.toolRegistry.declarationOf(id);
  for (const method of ["AppCenterRpc.listInstalled", "AppCenterRpc.listUpdates"]) {
    const source = (result) => sourceOf("os_rpc_call", { method, params: {} }, { ok: true, result }, { declarationOf });
    assert.equal(await source([]), null, method);
    assert.equal(await source([{ id: "org.appmage.Files", name: "Files", builtIn: true }]), null, method);
    assert.equal(await source([{ id: "com.maker.App", name: "App", description: "words" }]), SOURCES.app, method);
  }
});

test("the open mail draft is a private read", async () => {
  const loop = makeLoop();
  await loop.openTrail("t", { userText: "go on" });
  const draft = ["os_semantic_ui", { kind: "command", id: "mail.composer.read", target: { appId: "org.appmage.Mail" } }];
  assert.equal((await decide(loop, draft)).privateRead, undefined);
  await read(loop, PAGE);
  assert.equal((await decide(loop, draft)).privateRead?.kind, "mail");
});

test("what a search on this computer found counts, our own catalogue does not", async () => {
  for (const [result, source] of [[{ result: { ok: true, items: ["x"] } }, SOURCES.found], [{ own: true, result: { ok: true } }, null]]) {
    let calls = 0;
    const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, { chat: async () => (calls += 1) === 1
      ? { message: { role: "assistant", content: "", tool_calls: [{ id: "c", function: { name: "os", arguments: JSON.stringify({ cmd: "find x" }) } }] } } : { message: { role: "assistant", content: "Done." } } }, quiet);
    loop._platformBootstrap = async () => "";
    Object.defineProperty(loop, "commands", { value: { commands: new Map(), resolve: async () => ({ command: "find", ...result }), prompt: () => "", shape: (value) => value } });
    await loop.startTurn({ threadId: "t", config: { provider: "p", model: "m", systemPrompt: "" }, history: [], homeDir: "/home/u" }, "go on");
    assert.deepEqual(loop._trails.get("t").heard(), source ? [source] : []);
  }
});

test("every kind has its words on the cards: for a read, and for a workflow that reads by itself", async () => {
  const { privateReadWords, workflowReadWords } = await import("../../agent/src/client/components/privateReadWords.js");
  const t = (text, params = {}) => text.replace(/\{\{(\w+)\}\}/gu, (_whole, name) => params[name]);
  for (const kind of PRIVATE_KINDS) {
    assert.match(privateReadWords({ kind, source: "a web page" }, t), /After reading a web page, the Assistant wants to read/u, kind);
    assert.notEqual(workflowReadWords([kind], t), "", `${kind}: an approved workflow says that it reads it`);
  }
});
