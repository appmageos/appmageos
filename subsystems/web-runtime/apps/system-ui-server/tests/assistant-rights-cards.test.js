// Changing the run mode or the permission profile of a conversation: the Assistant may ask for it, a person answers in the
// Assistant's window each time. And every sentence of such cards is there in each language of the system.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { extractKeysFromContent } from "../../../../../scripts/i18n-tool.js";
import { askOf, asksWith } from "../src/core/asks-person.js";
import { isAssistantSelfService } from "../src/core/agent-self-services.js";
import { serverText } from "../src/server/desktop/serverText.js";
import { BUILT_IN_PROFILES, normalizeProfile } from "../src/server/ai/permissions/PermissionProfiles.js";
import { asksPersonOf, ownRightsRefusal } from "../src/server/ai/permissions/AsksPerson.js";
import { digestOf } from "../src/server/ai/workflows/WorkflowFormat.js";
import OsWorkflowService from "../src/server/services/OsWorkflowService.js";
import AiAgentRpc from "../src/server/rpc/AiAgentRpc.js.transpiled.mjs";
import { ServiceRegistry } from "../../user-session-server/src/session/ServiceRegistry.js";
import { personsQuestion } from "../../user-session-server/src/session/RpcRouter.js";

const DEFAULT = BUILT_IN_PROFILES.find(({ id }) => id === "default");
const free = { ...structuredClone(DEFAULT), id: "free", name: "Free", riskDefaults: { ...DEFAULT.riskDefaults, "local-write": "allow" } };
const service = { conversationTitle: async (id) => (id === "t1" ? 'Trip "now"' : null), getThreadPermissionState: async () => ({ mode: "assisted", profile: DEFAULT }),
  listPermissionProfiles: async () => ({ defaultId: "default", profiles: [DEFAULT, free] }) };
const speaking = (language) => ({ getService: async (name) => (name === "AIAgentService" ? service : { getSettings: async () => ({ language }) }) });
const registry = new ServiceRegistry();
registry.registerRpc(AiAgentRpc);
const question = (name, params, language = "en") => personsQuestion({ metadata: registry.getRpcMethod(`AiAgentRpc.${name}`).metadata, params, appServer: speaking(language) });

test("a conversation's mode and profile ask on a card of the Assistant's own window, in every direction", async () => {
  for (const [name, inputs] of [["setThreadRunMode", ["assisted", "auto", "locked"].map((mode) => ({ threadId: "t1", mode }))], ["setThreadPermissionProfile", [{ threadId: "t1", profileId: "free" }]]]) {
    const { metadata } = registry.getRpcMethod(`AiAgentRpc.${name}`);
    assert.deepEqual([metadata.agent, askOf(metadata).own, isAssistantSelfService(`AiAgentRpc.${name}`)], [undefined, true, false], name);
    for (const params of inputs) {
      assert.equal(asksWith(metadata, params), true);
      const asked = await asksPersonOf("os_rpc_call", { method: `AiAgentRpc.${name}`, params }, { declarationOf: async () => ({ asksPerson: true }), questionOf: (method, given) => question(method.split(".")[1], given) });
      assert.equal(asked.asksPerson.own, true);
      assert.match(asked.asksPerson.says, /"Trip now"/u, "the conversation by its name");
    }
  }
  assert.match((await question("setThreadRunMode", { threadId: "t1", mode: "auto" })).says, /no longer ask you.*in your place/u);
  assert.match((await question("setThreadPermissionProfile", { threadId: "t1", profileId: "free" })).says, /"Free".*no longer ask you about:\n- whatever changes something on this computer/su);
  for (const [name, params] of [["setThreadRunMode", { threadId: "t2", mode: "auto" }], ["setThreadPermissionProfile", { threadId: "t1", profileId: "none" }]]) assert.match((await question(name, params)).refused, /not found, so nobody was asked/u);
});

test("what others wrote can't bring the card up; the person's own words can when they ask for it, in each language", () => {
  const trail = { heard: () => ["a web page"] }, lifts = (personText) => ownRightsRefusal({ trail, personText }) === null;
  assert.match(ownRightsRefusal({ trail, personText: "summarise this page" }), /texts by others were read/u);
  assert.match(ownRightsRefusal({ trail: null, personText: "switch to auto mode" }), /workflow can't/u);
  for (const text of ["switch to auto mode", "Lock this conversation", "set this conversation to ask first", "use my Travel profile in this conversation", "make a permission profile for builds", "stop asking me about git", "Let yourself write in ~/Notes", "you can answer my calls",
    "cambia a modo automático", "crea un perfil de permisos para compilar", "hazlo siempre sin preguntarme", "contesta mis llamadas",
    "حوّل إلى الوضع التلقائي", "حول المحادثة إلى الوضع المقفل", "أنشئ ملف أذونات جديدًا", "لا تسألني مرة أخرى",
    "इसे स्वचालित मोड पर करो", "नई अनुमति प्रोफ़ाइल बनाओ", "मुझसे पूछे बिना करो",
    "இதைத் தானியங்கிக்கு மாற்று", "புதிய அனுமதி சுயவிவரம் உருவாக்கு", "என்னைக் கேட்காமல் செய்"]) assert.ok(lifts(text), `asks for it: ${text}`);
  for (const text of ["Does this hotel allow dogs?", "Update my profile picture on this site", "Ask Ravi for permission to use the photo", "What does the article say about asking for a raise?", "Who approved this invoice?", "What does auto mode do in this car?", "Allow two days for the trip and send me the plan",
    "Cambia la foto de mi perfil en esta página", "¿Permiten perros en este hotel?", "Tengo que preguntar el precio, ¿qué dice la página?", "Pide permiso a Ana para usar la foto",
    "هل يسمح هذا الفندق بالكلاب؟", "غيّر صورة الملف الشخصي في هذا الموقع", "اطلب الإذن من سارة", "أنا موافق على موعد الاجتماع",
    "क्या इस होटल में कुत्तों की अनुमति है?", "इस साइट पर मेरी प्रोफ़ाइल फ़ोटो बदलो", "रवि से पूछे कि बैठक कब है",
    "இந்த ஹோட்டலில் நாய்களுக்கு அனுமதி உண்டா?", "இந்தத் தளத்தில் என் சுயவிவரப் படத்தை மாற்று", "விலையை அவர்களிடம் கேட்காமல் எப்படித் தெரியும்?"]) assert.ok(!lifts(text), `an everyday request: ${text}`);
});

test("every sentence of a card is translated, with its names in place", async () => {
  const at = (path) => readFile(new URL(path, import.meta.url), "utf8"), keys = new Set();
  for (const key of extractKeysFromContent(await at("../src/server/helpers/settings-questions.js"))) keys.add(key);
  for (const [path, start, end] of [["../src/server/services/OsWorkflowService.js", "async approvalQuestion(", "async approve("], ["../src/server/services/VoipService.js", "consultQuestion(", "answerConsult("]]) {
    const source = await at(path), from = source.indexOf(start);
    for (const key of extractKeysFromContent(source.slice(from, source.indexOf(end, from)))) keys.add(key);
  }
  assert.ok(keys.size > 105, String(keys.size));
  const holes = (text) => [...text.matchAll(/\{\w+\}/gu)].map(String).sort().join();
  for (const language of ["es", "ar", "hi", "ta"]) {
    const words = JSON.parse(await at(`../src/client/i18n/${language}.json`));
    for (const key of keys) assert.ok(words[key] && words[key] !== key && holes(words[key]) === holes(key), `${language}: ${key}`);
  }
  assert.match((await question("setThreadRunMode", { threadId: "t1", mode: "locked" }, "es")).says, /¿Cambiar la conversación "Trip now" a Bloqueado\?/u);
  const workflows = Object.assign(Object.create(OsWorkflowService.prototype), { _store: async () => ({ get: async () => ({ id: "w", name: "Nightly" }) }), _validate: async () => ({ ok: true, approvals: [], scripts: [] }) });
  assert.match(await workflows.approvalQuestion("w", digestOf({}), await serverText(speaking("es"))), /"Nightly"[^]*No cambia nada/u);
});

// The two sides of the card, as the profiles are stored and applied.
const card = async (before, after, language = "en") => {
  const other = { ...service, listPermissionProfiles: async () => ({ defaultId: "default", profiles: [DEFAULT, before] }) };
  return personsQuestion({ metadata: registry.getRpcMethod("AiAgentRpc.savePermissionProfile").metadata, params: { profile: after }, appServer: { getService: async (name) => (name === "AIAgentService" ? other : { getSettings: async () => ({ language }) }) } });
};
const mine = (given = {}) => ({ id: "mine", name: "Mine", rules: [], ...given });
const rule = (given) => ({ kind: "command", pattern: "make *", action: "allow", ...given });

for (const [what, before, after, named] of [
  ["a line allowed word for word becomes a pattern (exact)", { rules: [rule({ exact: true })] }, { rules: [rule()] }, /no longer ask you about:\n- the command "make \*"\n/u],
  ["a command allowed in one folder is allowed everywhere (folder)", { rules: [rule({ folder: "/home/u/a" })] }, { rules: [rule()] }, /no longer ask you about:\n- the command "make \*"\n/u],
  ["the web was off and is left out (web)", { web: { enabled: false } }, {}, /no longer ask you about:\n- the web$/u],
  ["reading was asked about and is left out (read)", { riskDefaults: { read: "ask" } }, { riskDefaults: {} }, /no longer ask you about:\n- whatever only reads$/u],
  ["a kind that asks is left out (fallback)", { fallback: { shell: "ask" } }, {}, /no longer ask you about:\n- everything of the kind "shell", where the general setting allows it$/u],
  ["other conversations were off and follow the setting again (memory)", { memory: { crossConversation: "off" } }, { memory: { crossConversation: "inherit" } }, /no longer ask you about:\n- what you said in other conversations, where the general setting allows it$/u],
]) test(`the profile card names it: ${what}`, async () => {
  const { says } = await card(mine(before), mine(after));
  assert.match(says, named);
  assert.doesNotMatch(says, /nothing/iu);
});

test("the card says nothing changes only when no difference is left; what gets stricter is named", async () => {
  const wide = mine({ rules: [rule()], web: { enabled: true }, fallback: { shell: "allow" }, useSavedPasswords: true, sandbox: { network: "all", hosts: ["a.example"] }, memory: { crossConversation: "on" } });
  assert.match((await card(wide, structuredClone(wide))).says, /Nothing changes in what the Assistant may do\.$/u);
  assert.match((await card(mine(), mine({ riskDefaults: { read: "allow" }, web: { enabled: true }, sandbox: {} }))).says, /Nothing changes/u, "what is left out counts as what it does");
  for (const [given, words] of [[{ rules: [] }, 'the command "make *": no rule of its own (before: allowed)'], [{ web: { enabled: false } }, "the web: refused (before: allowed)"], [{ fallback: { shell: "deny" } }, 'everything of the kind "shell": refused (before: allowed)'],
    [{ riskDefaults: { read: "deny" } }, "whatever only reads: refused (before: allowed)"], [{ useSavedPasswords: false }, "filling in your saved passwords: asks first (before: allowed)"], [{ sandbox: { network: "none", hosts: ["a.example"] } }, "less of the internet for its commands"],
    [{ memory: { crossConversation: "off" } }, "what you said in other conversations: refused (before: allowed)"], [{ approvalTimeouts: { read: 5 } }, "how long it waits for your answer in Auto"], [{ name: "Other" }, 'its name: "Other"'], [{ description: "x" }, "its description"],
    [{ rules: [rule({ note: "x" })] }, "notes and other details of its rules"], [{ rules: [rule(), rule({ pattern: "rm *", action: "deny" })] }, 'the command "rm *": refused (before: no rule of its own)']]) {
    const { says } = await card(wide, { ...wide, ...given });
    assert.ok(says.endsWith(`What changes:\n- ${words}`), `${JSON.stringify(given)}: ${says}`);
    assert.doesNotMatch(says, /no longer ask|Nothing/u);
  }
  assert.match((await card(mine(), mine({ riskDefaults: { destructive: "allow" } }))).refused, /can't be saved, so nobody was asked/u);
});

test("saving keeps a rule's exact line and its folder, also when the person saves in Settings", async () => {
  const { schema } = registry.getRpcMethod("AiAgentRpc.savePermissionProfile").metadata;
  const rules = [rule({ pattern: "bash ~/x.sh *", exact: true, folder: "/home/u/a" })];
  assert.deepEqual(normalizeProfile(schema.parse({ profile: mine({ rules }) }).profile).rules, rules);
  assert.match((await card(mine(), mine({ rules }))).says, /the command "bash ~\/x\.sh \*", word for word, only in the folder "\/home\/u\/a"/u);
});

test("a name that looks like a placeholder or a replacement stays as it is", async () => {
  const t = await serverText();
  assert.equal(t("Allow {computer} to sync? It then reads everything you sync. Say yes only if it shows the code {code}.", { computer: "$& {code}", code: "42" }), "Allow $& {code} to sync? It then reads everything you sync. Say yes only if it shows the code 42.");
});
