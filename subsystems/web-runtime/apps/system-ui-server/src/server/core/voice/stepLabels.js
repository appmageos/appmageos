// What the Assistant is doing, in a few plain words, for the voice card ("Searching the
// web…") and for the short line spoken before a slow step when the model said nothing first
// ("Let me check the web."). One source for both, from the operation the step runs.
//
// Seen in a showcase recording (2026-12-10): only a step that waits on the network gets a
// spoken line. Every action went through the os tool, which had no entry, so each one opened with
// "One moment." before the answer; local steps take milliseconds and the card label is enough.

const RPC_AREAS = [
  [/^Calendar/u, "Checking your calendar", null],
  [/^Contacts?/u, "Looking up your contacts", null],
  [/^(Chat|Messag|Whats)/u, "Checking your messages", "Let me check your messages."],
  [/^Media/u, "Checking your media", null],
  [/^Wallpaper/u, "Changing the wallpaper", null],
  [/^System/u, "Checking the system", null],
  [/^Mail/u, "Checking your mail", "Let me check your mail."],
];

const TOOLS = {
  web_search: ["Searching the web", "Let me look that up."],
  web_fetch: ["Reading a web page", "Let me read that."],
  read_file: ["Reading a file", null],
  list_directory: ["Looking through your files", null],
  search_files: ["Searching your files", null],
  write_file: ["Saving a file", null],
  edit_file: ["Editing a file", null],
  delete_file: ["Deleting a file", null],
  run_shell_command: ["Running a command", null],
  spawn_agent: ["Starting a background agent", null],
  list_agents: ["Checking background agents", null],
  stop_agent: ["Stopping a background agent", null],
  message_agent: ["Messaging a background agent", null],
  search_memory: ["Searching memory", null],
  search_conversation_history: ["Searching past conversations", null],
  read_conversation: ["Reading a past conversation", null],
  actions: ["Working in an app", null],
  os_semantic_ui: ["Working in an app", null],
  arrange_windows: ["Arranging windows", null],
  phone_call: ["Placing a call", null],
};

/** The os tool's commands by their first word(s): "web search ...", "calendar move ...". */
const OS_COMMANDS = [
  [/^web search\b/u, "web_search"],
  [/^web fetch\b/u, "web_fetch"],
  [/^files? (read|cat)\b/u, "read_file"],
  [/^files? (edit|write)\b/u, "edit_file"],
  [/^files?\b/u, "list_directory"],
  [/^(shell|run)\b/u, "run_shell_command"],
  [/^agent spawn\b/u, "spawn_agent"],
  [/^(memory|recall)\b/u, "search_memory"],
  [/^call\b/u, "phone_call"],
];
const OS_AREAS = [
  [/^calendar\b/u, "Calendar"], [/^contacts?\b/u, "Contacts"], [/^(chat|messages?|whatsapp)\b/u, "Chat"],
  [/^mail\b/u, "Mail"], [/^media\b/u, "Media"], [/^wallpaper\b/u, "Wallpaper"],
];

// Instant or self-describing steps: nothing to show or say.
const SILENT = new Set(["end_voice", "show", "avatar_control", "os_discover", "check_permission", "request_permissions"]);
const WORKING = { label: "Working on it", preamble: null };

function rpcStep(method) {
  const area = RPC_AREAS.find(([re]) => re.test(String(method || "")));
  return area ? { label: area[1], preamble: area[2] } : WORKING;
}

/** { label, preamble } for a step, or null for one that needs no word. */
export function stepLabel({ toolName, args } = {}) {
  if (!toolName || SILENT.has(toolName)) return null;
  if (toolName === "os_rpc_call") return rpcStep(args?.method);
  if (toolName === "os") {
    const raw = String(args?.cmd || "").trim();
    const rpc = raw.match(/^do rpc:([\w.]+)/u);
    const cmd = raw.toLowerCase();
    if (rpc) return rpcStep(rpc[1]);
    const tool = OS_COMMANDS.find(([re]) => re.test(cmd));
    if (tool) return stepLabel({ toolName: tool[1] });
    const area = OS_AREAS.find(([re]) => re.test(cmd));
    return area ? rpcStep(area[1]) : WORKING;
  }
  const known = TOOLS[toolName];
  if (known) return { label: known[0], preamble: known[1] };
  return WORKING;
}
