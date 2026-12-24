// Reading the person's mail, chats, clipboard or terminal after somebody else's text has come into the
// conversation. A page, a mail or a file may hold words written to steer the Assistant, so from then on such a
// read is the person's to decide, unless they asked for that kind of thing in their own words. Reading them is
// free before anything from outside was read, and once the person has said yes for that kind.
//
// What a read reveals is declared where it is made: `private: "mail"` on an RPC method or an app command, or its
// app permission (mail.read, messages.read, clipboard.read). `private: "none"` for one of those that holds
// nothing of it (a list of accounts).
import { isOsCfg, namedOsCfg, osCfgCommand, osCfgMethods, rpcCallOf } from "../commands/cli/osCfgCommand.js";
import { RPC_TOOLS, realOperations } from "./RealOperation.js";
import { parseCommandLine } from "./ShellLine.js";
import { OWN_STATE_APPS, ownStateRead } from "./OwnStateReads.js";
import { titleIsOwn } from "../catalogue/ScreenContext.js";

export const PRIVATE_KINDS = Object.freeze(["mail", "chats", "clipboard", "terminal"]);

/** Where a text came from when it has no name of its own. The conversation shows them translated. */
export const SOURCES = Object.freeze({
  mail: "your mail", chats: "your chats", clipboard: "your clipboard", terminal: "the Terminal",
  search: "a web search", page: "a web page", file: "a file", command: "a command's output", app: "an installed app", notification: "a notification",
  calendar: "your calendar", message: "a message you did not write", helper: "a helper's report", project: "a project", contacts: "your contacts", found: "a search on this computer", window: "the title of a window", recalled: "an earlier conversation", earlier: "something earlier in this conversation",
});

const WANTS = Object.freeze({ mail: "read your mail", chats: "read your chats", clipboard: "read your clipboard", terminal: "read what is in your Terminal" });

// The words a person uses for each kind, in the languages of AppMageOS. Somebody asking what a person said or
// wrote means mail and chats alike, and so does somebody asking what they have missed.
const SAID = [/\b(?:say|says|said|told|tell(?:s|ing)?\s+me\s+what|repl(?:y|ies|ied)|answer(?:ed|s)?\s+me|wrote|written|texted|sent\s+me|send\s+me|heard\s+from|hear\s+(?:back\s+)?from|unread|missed|catch\s+me\s+up|caught\s+up|brief(?:ing)?|my\s+day|what['’]?s\s+(?:new|up)|anything\s+(?:new|urgent|important|i\s+should\s+know))\b/iu,
  /\b(?:dijo|dice|respondi[oó]|contest[oó]|escribi[oó]|mand[oó]|envi[oó]|sin\s+leer|perdido|novedades|mi\s+d[ií]a|al\s+d[ií]a)(?!\p{L})/iu,
  /(?:قال|رد|كتب|أرسل|ارسل|غير\s+مقروء|فاتني|يومي|الجديد)/u, /(?:कहा|बोला|जवाब|लिखा|भेजा|अपठित|छूट|मेरा\s+दिन|नया\s+क्या)/u, /(?:சொன்ன|பதில்|எழுதின|அனுப்பின|படிக்காத|தவறவிட்ட|என்\s+நாள்|புதிதாக)/u];
const ASKED = Object.freeze({
  mail: [/\b(?:e-?mails?|mails?|inbox|gmail|outlook|newsletters?|correos?|bandeja|bz[oó]n)\b/iu, /(?:بريد|إيميل|ايميل|الوارد)/u, /(?:मेल|इनबॉक्स)/u, /(?:மின்னஞ்சல்|மெயில்|இன்பாக்ஸ்)/u,
    /\b(?:messages?|mensajes?)\b/iu, /(?:رسالة|رسائل|رسايل)/u, /(?:संदेश|मैसेज)/u, /(?:செய்தி|மெசேஜ்)/u, ...SAID],
  chats: [/\b(?:chats?|messages?|dms?|whatsapp|telegram|signal|slack|discord|sms|texts?\s+(?:from|with)|conversations?|mensajes?|conversaci[oó]n(?:es)?)\b/iu,
    /(?:رسالة|رسائل|رسايل|محادث|دردش|واتساب|تيليجرام|تلغرام)/u, /(?:चैट|संदेश|मैसेज|बातचीत|व्हाट्सऐप|व्हाट्सएप|टेलीग्राम)/u, /(?:அரட்டை|செய்தி|மெசேஜ்|உரையாடல்|வாட்ஸ்அப்|வாட்சப்|டெலிகிராம்)/u, ...SAID],
  clipboard: [/\b(?:clipboard|copy|copied|paste[ds]?|pasting|portapapeles|copi(?:[eé]|ado|ada|ar|aste)|peg(?:a|ar|ado|ue)|cop[ií]a)(?!\p{L})/iu, /(?:الحافظة|نسخ|لصق|الصق)/u, /(?:क्लिपबोर्ड|कॉपी|पेस्ट|चिपका)/u, /(?:கிளிப்போர்டு|நகலெடு|நகலகம்|ஒட்டு|காப்பி|பேஸ்ட்)/u],
  terminal: [/\b(?:terminals?|shell|console|command\s+line|prompt|commands?|build|compil\w*|errors?|fail(?:s|ed|ing|ure)?|output|logs?|terminal(?:es)?|consola|comandos?|error(?:es)?|fall[oóa]\w*|salida)(?!\p{L})/iu,
    /(?:الطرفية|طرفية|الأمر|أمر|خطأ|فشل|مخرجات|سجل)/u, /(?:टर्मिनल|कमांड|कमाण्ड|त्रुटि|एरर|विफल|आउटपुट|लॉग)/u, /(?:டெர்மினல்|முனையம்|கட்டளை|பிழை|தோல்வி|வெளியீடு|பதிவு)/u],
});

/** The kinds of the person's things their own words ask for. */
export const kindsAskedFor = (text) => PRIVATE_KINDS.filter((kind) => ASKED[kind].some((words) => words.test(String(text ?? ""))));

/** What of the person's one call reads: ["mail", ...]. A line of os-cfg calls counts like the calls themselves. */
export async function privateKindsOf(toolName, args = {}, { declarationOf = async () => null } = {}) {
  const kinds = new Set();
  const add = (kind) => { if (PRIVATE_KINDS.includes(kind)) kinds.add(kind); };
  const ofCall = async (tool, input) => { for (const { id } of realOperations(tool, input)) if (id) add((await declarationOf(id))?.private); };
  if (RPC_TOOLS.has(toolName) || toolName === "os_semantic_ui") await ofCall(toolName, args);
  if (toolName === "run_shell_command") {
    for (const { argv } of parseCommandLine(String(args?.command ?? "")).commands) {
      if (!argv.length || !namedOsCfg(argv[0])) continue;
      const call = rpcCallOf(argv);
      if (call) await ofCall("os_rpc_call", call); else add(osCfgCommand(argv)?.private);
    }
  }
  return [...kinds];
}

/**
 * Where the answers of the Assistant's own tools come from: one of SOURCES, from the answer. Null only when this one
 * answer holds nothing of anybody else's. A tool that stands neither here nor in OWN_STATE_TOOLS counts as
 * SOURCES.earlier: a new tool brings somebody else's text until its entry says why it does not.
 */
const remembered = (value) => (value?.ok === false || value?.own === true ? null : SOURCES.recalled);
const TOOL_SOURCES = Object.freeze({
  web_search: () => SOURCES.search,
  web_fetch: (value, args) => hostOf(value?.result?.url || value?.url || args?.url) || SOURCES.page,
  read_file: () => SOURCES.file, search_files: () => SOURCES.file,
  shell_read_output: () => SOURCES.command, shell_write_stdin: () => SOURCES.command, run_privileged: () => SOURCES.command, actions: () => SOURCES.command,
  search_memory: remembered, read_conversation: remembered,
  search_conversation_history: (value) => (value?.count === 0 ? null : SOURCES.earlier),
  wait_agents: (value) => (helperWords(value) ? SOURCES.helper : null), list_agents: (value) => (helperWords(value) ? SOURCES.helper : null),
  projects_read: () => SOURCES.project, projects_write: () => SOURCES.project, creator_context: () => SOURCES.project,
  phone_call: () => SOURCES.message, // what the other side said
});
// What the list of helpers says without any of their words (SubAgentManager.summary): the task is the Assistant's own.
const HELPER_STATE = new Set(["agentId", "name", "status", "parentThreadId", "rootThreadId", "childThreadId", "depth", "task", "model", "backendId", "thinkingLevel", "mode",
  "tools", "narrow", "undeliveredEvents", "lastEventSeq", "createdAt", "updatedAt", "kind", "callId"]);
const helperWords = (value) => Boolean(value?.events) || (value?.agents || []).some((agent) => Object.entries(agent || {}).some(([key, said]) => said && !HELPER_STATE.has(key)));

const JUDGED_BY_OPERATION = "operationSource judges each operation it runs";
const OWN_WORDS = "answers with whether it was done";
const ACCESS = "answers with what the Assistant may do here";
const JOB_STATE = "names of jobs and whether they run; their output comes with shell_read_output";
const SECRET_NAMES = "names of secrets and whether they were used, never other text";
const SCREEN_STATE = "windows and controls of this computer";
const HELPER_SET_UP = "a helper's id and state; its words come with wait_agents";
/** The exceptions: tools whose answers hold nobody else's text, each with the reason. */
export const OWN_STATE_TOOLS = Object.freeze({
  os: JUDGED_BY_OPERATION, os_rpc_call: JUDGED_BY_OPERATION, os_semantic_ui: JUDGED_BY_OPERATION,
  os_discover: "our own catalogue of commands; what it lists of the screen is judged by its titles", os_cfg_list_rpc_methods: "our own catalogue of commands",
  list_directory: "names of files, like the windows of this computer; their contents come with read_file",
  write_file: OWN_WORDS, edit_file: OWN_WORDS, delete_file: OWN_WORDS,
  grant_file_scope: ACCESS, request_sandbox_access: ACCESS, request_permissions: ACCESS, permissions_status: ACCESS, check_permission: ACCESS,
  shell_list_jobs: JOB_STATE, shell_kill_job: JOB_STATE,
  secret_list: SECRET_NAMES, secret_generate: SECRET_NAMES, secret_fill: SECRET_NAMES, secret_show: SECRET_NAMES, secret_type: SECRET_NAMES,
  avatar_control: SCREEN_STATE, arrange_windows: SCREEN_STATE, show: SCREEN_STATE, end_voice: OWN_WORDS,
  manage_triggers: "the wake-ups the Assistant set up itself",
  spawn_agent: HELPER_SET_UP, send_message: HELPER_SET_UP, followup_task: HELPER_SET_UP, interrupt_agent: HELPER_SET_UP, stop_agent: HELPER_SET_UP,
  resume_agent: HELPER_SET_UP, close_agent: HELPER_SET_UP, update_agent: HELPER_SET_UP, report_to_parent: OWN_WORDS,
});

const hostOf = (address) => { try { return new URL(String(address)).hostname.replace(/^www\./u, "") || null; } catch { return null; } };

const CALENDAR_READS = /^(?:rpc:CalendarRpc\.|app:org\.appmage\.Calendar:calendar\.(?:occurrences|event\.read|ics\.export)$)/u;

/** What an os-cfg line printed, as the data it is; undefined when it can't be read as one. */
function printed(value) {
  const text = value?.stdout ?? value?.output;
  try { return JSON.parse(String(text)); } catch { return undefined; }
}

/**
 * Whether calendar data holds words of somebody else: an entry that is not marked as the person's own (`own`, kept
 * with each entry by UnifiedCalendarService), a calendar somebody else shares, or iCalendar text, which has no mark.
 */
function holdsOthersEntries(data) {
  if (typeof data === "string") return data.includes("BEGIN:VEVENT");
  if (!data || typeof data !== "object" || data.own === true) return false;
  if (!Array.isArray(data)) {
    if (typeof data.accessRole === "string") return data.accessRole !== "owner";
    if (["title", "description", "location"].some((field) => typeof data[field] === "string" && data[field])) return true;
  }
  return Object.values(data).some(holdsOthersEntries);
}

/** Whether a list of windows, tabs or pages has a title that is not ours: a page, a document or a program chose it. */
function holdsOthersTitle(data, titles) {
  if (!data || typeof data !== "object") return false;
  const app = /^org\.appmage\.(\w+)$/u.exec(data.appId)?.[1];
  if (typeof data.title === "string" && !titleIsOwn(data.title, app ? [...titles, app] : titles)) return true;
  return Object.values(data).some((value) => holdsOthersTitle(value, titles));
}
/** Whether a list names an app that is not part of the system: its maker wrote its name and description. */
const holdsOthersApp = (data) => Boolean(data) && typeof data === "object"
  && ((typeof data.id === "string" && data.builtIn !== true) || Object.values(data).some(holdsOthersApp));

/** The reads judged by what they answered: which, whether the answer holds somebody else's text, and whose. */
export const JUDGED_READS = Object.freeze([
  [/^rpc:(?:DesktopWindowRpc\.(?:listWindows|listCompositorViews|listCaptureSources|listFrozenWindows|getWorkspaceState)|UiControllerRpc\.(?:surfaces|resolveTarget))$/u, holdsOthersTitle, SOURCES.window],
  [/^rpc:AppCenterRpc\.(?:listInstalled|listUpdates)$/u, holdsOthersApp, SOURCES.app],
]);
const LIVE_LISTS = new Set(["live_list", "live_resolve"]); // os_discover: what is on the screen

/** The same for what an os-cfg line printed; what can't be read as data may hold them. */
const printedOthersEntries = (value) => { const data = printed(value); return data === undefined || holdsOthersEntries(data); };

/**
 * Whose text a call's answer brought in: a site by its name, else one of SOURCES. Null for the computer's own state
 * (settings, windows titled only with our own words) and the person's own calendar entries: asking after each of those
 * would teach people to click yes. `ownTitles`: the names of our apps, in every language.
 */
export async function sourceOf(toolName, args, value, { kinds = [], declarationOf = async () => null, ownTitles = async () => [], fromShell = false } = {}) {
  const page = () => hostOf(value?.url || value?.page?.url || value?.result?.url) || SOURCES.page;
  if (Object.hasOwn(TOOL_SOURCES, toolName)) return TOOL_SOURCES[toolName](value, args);
  if (kinds.length) return SOURCES[kinds[0]];
  if (toolName === "run_shell_command") {
    const lines = parseCommandLine(String(args?.command ?? "")).commands.map(({ argv }) => argv);
    if (!lines.length || !lines.every((argv) => argv.length && isOsCfg(argv[0]))) return SOURCES.command;
    for (const argv of lines) {
      const command = osCfgCommand(argv);
      const group = command?.path[0];
      if (group === "web") return SOURCES.page;
      if (group === "calendar") { if (!command.help && printedOthersEntries(value)) return SOURCES.calendar; continue; }
      if (group === "memory") { if (!command.help && printed(value)?.own !== true) return SOURCES.recalled; continue; }
      // A named command counts like the methods it says it calls.
      const call = rpcCallOf(argv);
      const calls = call ? [call] : command?.help ? [] : osCfgMethods(argv).map((method) => ({ method, params: {} }));
      // What a line prints that names no method we know, and is none of our own guides.
      if (!calls.length && !command?.help && !["docs", "caps", "help"].includes(group)) return SOURCES.command;
      for (const one of calls) {
        const source = await sourceOf("os_rpc_call", one, value, { declarationOf, ownTitles, fromShell: true });
        if (source) return source;
      }
    }
    return null;
  }
  if (!Object.hasOwn(OWN_STATE_TOOLS, toolName)) return SOURCES.earlier;
  if (toolName === "os_discover" && LIVE_LISTS.has(args?.operation)) return holdsOthersTitle(value, await ownTitles()) ? SOURCES.window : null;
  for (const operation of realOperations(toolName, args)) {
    const source = await operationSource(operation, { value, page, args, declarationOf, ownTitles, fromShell });
    if (source) return source;
  }
  return null;
}

// Reads with a name for where their text comes from. The first that fits counts.
const READ_SOURCES = Object.freeze([
  [/^rpc:AiAgentRpc\.webSearch$/u, SOURCES.search],
  [/^rpc:AiAgentRpc\.(?:getHistory|searchThread|listThread)/u, SOURCES.recalled],
  [/^rpc:AiAgentRpc\.listSubAgents$/u, SOURCES.helper],
  [/^rpc:NotificationRpc\.(?:list|summar)/u, SOURCES.notification],
  [/^rpc:ProjectsRpc\./u, SOURCES.project],
  [/^(?:rpc:ContactsRpc\.|app:org\.appmage\.Contacts:)/u, SOURCES.contacts],
  [/^rpc:OmniSearchRpc\./u, SOURCES.found],
  [/^rpc:(?:MachinesComponentRpc\.getLogs|AppCenterRpc\.getContainerLogs)$/u, SOURCES.command],
  [/^app:org\.appmage\.(?:Machines:machines\.component\.logs|AppCenter:appcenter\.container\.logs)/u, SOURCES.command],
  [/^app:org\.appmage\.(?:Office|TextEditor|Files|Photos|Media|Draw):/u, SOURCES.file],
  [/^app:org\.appmage\.Mail:/u, SOURCES.mail],
  [/^app:org\.appmage\.Chat:/u, SOURCES.chats],
  [/^app:org\.appmage\.Terminal:/u, SOURCES.terminal],
]);
const CHANGES = new Set(["local-write", "outward", "destructive", "privileged"]);

/**
 * Whose text one operation's answer holds. A change answers with what it did. Every read counts as somebody else's
 * text unless its declaration (`returns: "own"`) or OwnStateReads.js says why not; so does an operation that can't be
 * told, like a step on a page.
 */
async function operationSource({ id, control, risk }, { value, page, args, declarationOf, ownTitles, fromShell }) {
  if (!id) {
    if (CHANGES.has(risk)) return null; // ends the session
    const app = control && (args?.target?.appId ?? args?.params?.target?.appId ?? /^app:([^:]+)$/u.exec(String(args?.params?.surface ?? ""))?.[1]);
    if (app === "org.appmage.Browser") return page();
    return app && Object.hasOwn(OWN_STATE_APPS, app) ? null : SOURCES.app;
  }
  if (/^(?:app:org\.appmage\.Browser:|rpc:OsBrowserRpc\.)/u.test(id)) return page();
  if (CALENDAR_READS.test(id)) return (fromShell ? printedOthersEntries(value) : holdsOthersEntries(value)) ? SOURCES.calendar : null;
  if (/^app:(?!org\.appmage\.)/u.test(id)) return SOURCES.app;
  const judged = JUDGED_READS.find(([which]) => which.test(id));
  if (judged) {
    const [, holds, source] = judged;
    const data = fromShell ? printed(value) : value; // what can't be read as data may hold them
    return data === undefined || holds(data, await ownTitles()) ? source : null;
  }
  const declared = await declarationOf(id);
  if (UI_STEPS.test(id)) return SOURCES.app;
  if (CHANGES.has(declared?.risk)) return null;
  if (declared?.returns === "own" || ownStateRead(id)) return null;
  if (Object.values(declared?.destinations || {}).includes("fetch")) return page();
  if (Object.values(declared?.paths || {}).some((mode) => mode.startsWith("read"))) return SOURCES.file;
  return READ_SOURCES.find(([which]) => which.test(id))?.[1] || SOURCES.earlier;
}
// Steps on a page that could not be read out of the call.
const UI_STEPS = /^rpc:UiControllerRpc\.(?:runBatch|executeSemantic)$/u;

/**
 * The read of the person's things this call may not make by itself: { kind, source }, or null.
 * @param {import("./Destinations.js").AddressTrail|null} trail the conversation's
 */
export async function privateRead(toolName, args, { trail = null, declarationOf } = {}) {
  if (!trail) return null;
  for (const kind of await privateKindsOf(toolName, args, { declarationOf })) {
    const source = trail.steers(kind);
    if (source) return { kind, source };
  }
  return null;
}

/** The question in words: "After reading example.com, the Assistant wants to read your clipboard." */
export const privateReadReason = ({ kind, source }) => `After reading ${source}, the Assistant wants to ${WANTS[kind]}.`;
