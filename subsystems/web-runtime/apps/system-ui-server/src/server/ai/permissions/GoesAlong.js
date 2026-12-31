// What a question about a call has to say besides its inputs: the files that are sent, and how many mails are deleted
// for good. It is looked up where the thing itself is kept (a draft, a message that waits), never taken from what the
// call says of it. A method that sends a file is added here; tests/goes-along.test.js finds one that is missing.
import { namedOsCfg, osCfgCallOf, rpcCallOf } from "../commands/cli/osCfgCommand.js";
import { RPC_TOOLS, realOperations } from "./RealOperation.js";
import { parseCommandLine } from "./ShellLine.js";
import { visibleText } from "./VisibleText.js";

const MOST_NAMES = 20;
const chat = (input) => async (service) => files(await (await service("UnifiedChatService")).filesThatGo(input));
const mail = (input) => async (service) => files(await (await service("UnifiedMailService")).filesThatGo(input));
const store = (input) => async (service) => {
  const { files: pictures, more } = await (await service("AppStoreService")).filesThatGo(input);
  return [files(pictures), more ? `Up to ${more} new ${more === 1 ? "picture" : "pictures"} of it ${more === 1 ? "is" : "are"} taken and sent too.` : ""].filter(Boolean).join(" ");
};
const forGood = (input) => async (service) => {
  if (input.messageIds?.length === 0) return "It names no mail, so nothing is deleted.";
  const count = (await (await service("UnifiedMailService")).countForGood(input)).length;
  const named = input.threadId && input.messageIds ? new Set(input.messageIds).size : 0;
  if (count < named) return `Of ${named === 1 ? "1 mail" : `${named} mails`}, what is in Trash is deleted for good, on the mail server too: ${count} now. This can't be undone.`;
  if (!count) return "Nothing of it is in Trash, so it moves to Trash and is not deleted for good.";
  return `${count === 1 ? "1 mail is" : `${count} mails are`} deleted for good, on the mail server too. This can't be undone.`;
};

const emptied = (input) => async (service) => {
  const count = await (await service("UnifiedMailService")).countToEmpty(input);
  return `Every mail in ${input.folder === "spam" ? "Spam" : "Trash"} is deleted for good, on the mail server too: ${count === 1 ? "1 mail" : `${count} mails`} on this computer, and any the server has besides. This can't be undone.`;
};

/** Per operation: its inputs -> a lookup, or null when this call has nothing to say. */
export const GOES_ALONG = Object.freeze({
  "rpc:MailRpc.sendMail": (p) => (p.attachments?.length || p.draftId ? mail({ attachments: p.attachments, draftId: p.draftId }) : null),
  "rpc:MailRpc.retryOutbox": (p) => mail({ outbox: true, outboxId: p.id }),
  "rpc:MailRpc.deleteMessage": (p) => (p.permanent === true ? forGood({ messageIds: [p.messageId] }) : null),
  "rpc:MailRpc.batchDeleteMessages": (p) => (p.permanent === true ? forGood({ messageIds: p.messageIds, includeThread: p.includeThread === true }) : null),
  "rpc:MailRpc.deleteThread": (p) => (p.permanent === true ? forGood({ threadId: p.threadId, messageIds: p.messageIds }) : null),
  "rpc:MailRpc.emptyFolder": (p) => emptied({ folder: p.folder, accountId: p.accountId }),
  "rpc:ChatRpc.sendMessage": (p) => (p.media?.length ? chat({ media: p.media }) : null),
  "rpc:ChatRpc.retryMessage": (p) => chat({ messageId: p.messageId }),
  "rpc:AppStoreRpc.publish": (p) => store({ project: p.project, screenshots: p.screenshots }),
  "rpc:AppStoreRpc.updateListing": (p) => store({ project: p.project, listingOnly: true }),
});

function sizeOf(bytes) {
  if (!Number.isFinite(bytes)) return "size not known";
  const units = ["bytes", "KB", "MB", "GB"];
  let i = 0, n = bytes;
  while (n >= 1000 && i < units.length - 1) { n /= 1000; i += 1; }
  return `${i && n < 10 ? n.toFixed(1) : Math.round(n)} ${units[i]}`;
}

/** A long name keeps its ending; "…" sends the request to where all of it is shown. */
const short = (text) => { const name = String(text).replace(/\s+/gu, " ").replaceAll('"', "'"); return name.length <= 100 ? name : `${name.slice(0, 80)}…${name.slice(-19)}`; };

function files(list) {
  if (!list?.length) return null;
  const said = list.slice(0, MOST_NAMES).map((file) => `"${short(file.name)}" (${sizeOf(file.sizeBytes)}${file.from ? `, from "${short(file.from)}"` : ""})`);
  return `${list.length === 1 ? "1 file goes" : `${list.length} files go`} along: ${said.join(", ")}${list.length > MOST_NAMES ? ` and ${list.length - MOST_NAMES} more` : ""}.`;
}

/** The calls of a step: the call itself, or the os-cfg calls of a command line. */
function callsOf(toolName, args) {
  if (toolName !== "run_shell_command") return RPC_TOOLS.has(toolName) || toolName === "os_semantic_ui" ? [[toolName, args]] : [];
  return parseCommandLine(String(args?.command ?? "")).commands.filter(({ argv }) => argv.length && namedOsCfg(argv[0]))
    .map((line) => rpcCallOf(line) || osCfgCallOf(line)).filter(Boolean).map((call) => ["os_rpc_call", call]);
}

/**
 * The sentences to put after the description of a step, or "". What can't be looked up is said too.
 * @param {(name: string) => Promise<object>} service a service of this session by its name
 */
export async function goesAlong(toolName, args, service, { timeoutMs = 3000 } = {}) {
  const said = [];
  for (const [tool, call] of callsOf(toolName, args)) {
    for (const { id, params } of realOperations(tool, call)) {
      const look = Object.hasOwn(GOES_ALONG, id ?? "") ? GOES_ALONG[id](params || {}) : null;
      if (!look) continue;
      let timer;
      const late = new Promise((_, reject) => { timer = setTimeout(reject, timeoutMs, new Error("too late")); });
      try { said.push(await Promise.race([look(service), late])); } catch { said.push("It could not be looked up which files or mails this is about."); } finally { clearTimeout(timer); }
    }
  }
  return visibleText(said.filter(Boolean).join(" "));
}
