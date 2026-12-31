// Whole services that control the Assistant itself (its turns, agents,
// triggers, settings, shortcuts) or elevation. Agents never call them: the tool registry refuses
// them at run time, and the capability catalogue leaves them out. Matched by prefix, so a new
// method is covered the day it is added. One definition for both.
const ASSISTANT_SELF_SERVICES = /^(AIAgent|AiAgent|SubAgent|AgentTrigger|AgentShortcut|AgentPermission|OSElevation|UserAccount)/u;

// Methods of those services that only choose a model and grant nothing ("use high
// thinking for background work" is a setting the person may ask for). Listed by full id, so the
// rest of the service stays out.
const AGENT_CALLABLE = new Set(["AiAgentRpc.getBackgroundModel", "AiAgentRpc.setBackgroundModel",
  // How full a conversation is and compacting it (its full history stays
  // visible), what is running in the background, and where and when the Assistant's messages
  // reach the person. Nothing here grants or approves anything: a sensitive approval still only
  // counts from a trusted channel (2026-12-06 test laptop: "how full is this conversation" had no command).
  "AiAgentRpc.getContextUsage", "AiAgentRpc.compactThread", "AiAgentRpc.listJobs",
  "AiAgentRpc.getNotifySettings", "AiAgentRpc.setNotifySettings",
  // How the Assistant addresses the person ("call me Kay", "don't use my name"); grants nothing.
  "AiAgentRpc.getAddressAs", "AiAgentRpc.setAddressAs",
  // How the desktop avatar looks: fixed keys (ai/AvatarLook.js), none of which grants, answers or instructs anything.
  "AiAgentRpc.getAvatarLook", "AiAgentRpc.setAvatarLook",
  // The model choices and the model this conversation runs on, and switching it when
  // the person asks ("use the faster model for this chat", "think harder"). Only the conversation
  // making the call: CURRENT_THREAD_ONLY below puts its id in, whatever id the agent passed.
  "AiAgentRpc.listModelChoices", "AiAgentRpc.getThreadModelOptions", "AiAgentRpc.setThreadModel",
  // The person's permission profiles. Each asks them on a card in the Assistant's window, which says what will no longer be
  // asked (asksPerson with `own`, core/asks-person.js); listing them asks nothing.
  "AiAgentRpc.listPermissionProfiles", "AiAgentRpc.savePermissionProfile", "AiAgentRpc.duplicatePermissionProfile",
  "AiAgentRpc.deletePermissionProfile", "AiAgentRpc.setDefaultPermissionProfile", "AiAgentRpc.setOwnReview",
  // The profile and the mode of a conversation: the same card.
  "AiAgentRpc.getThreadPermissionState", "AiAgentRpc.setThreadPermissionProfile", "AiAgentRpc.setThreadRunMode"]);

/**
 * Methods an agent may call only on the conversation making the call. The tool layer
 * sets params.threadId to that conversation (another id is replaced, never used) and refuses the
 * call when there is none.
 */
export const CURRENT_THREAD_ONLY = new Set(["AiAgentRpc.getThreadModelOptions", "AiAgentRpc.setThreadModel",
  // A message or question sent to the person's phone belongs to the conversation that sent it
  // (their answer from MageLink comes back there).
  "ConnectedDevicesRpc.send"]);

/**
 * True for a service or RPC class name ("AIAgentService", "AiAgentRpc"), or a full method id
 * ("AiAgentRpc.setThreadPermissions"), an agent may not call.
 */
export function isAssistantSelfService(name) {
  const text = String(name || "");
  if (AGENT_CALLABLE.has(text)) return false;
  return ASSISTANT_SELF_SERVICES.test(text) || SECRET_BEARING.test(text) || PAGE_SCRIPT.test(text);
}

// What the os-cfg commands that the Assistant may run (`os-cfg web`, `agents`, `triggers`, `avatar`,
// `permissions show`) call. The command was checked against the conversation's permissions before it ran.
const BEHIND_COMMANDS = new Set(["cancelTrigger", "controlAvatar", "controlSubAgent", "getThreadPermissionState", "getWebToolsStatus",
  "listPermissionProfiles", "listSubAgents", "listTriggers", "webFetch", "webSearch"].map((name) => `AiAgentRpc.${name}`));

/** True for a method that a program started by the Assistant or an automation never reaches on the session's socket. */
export function refusedForMarkedProgram(method) {
  return isAssistantSelfService(method) && !BEHIND_COMMANDS.has(String(method));
}

// Keyring methods that return, take or unlock secret values. The Assistant uses
// secrets only by name (secret_list / secret_generate / secret_fill / secret_type / secret_show),
// so a value never reaches the model; these stay with the Wallet and the OS prompts.
const SECRET_BEARING = /^Keyring(Rpc|Service)\.(getSecrets|saveSecret|unlockDatabase|createDatabase|respondToPrompt|reportSecretOnScreen|takeRevealRequest|confirmOwnPassword|revealSecret|endRevealGrant|listCredentials|endRevealGrants)$/u;

// Arbitrary script in a web page (dev images) would read password fields and press
// consent buttons or CAPTCHAs past the Browser's page gates; the Assistant uses browser.page.*.
const PAGE_SCRIPT = /^OsBrowser(Rpc|Service)\.evaluateJs$/u;
