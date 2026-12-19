// A turn's trace (message.toolActivity) holds tool calls in the order they ran,
// plus what the model said between them ({kind:"text"}) and steers the user sent while it
// worked ({kind:"steer"}). The timeline is rebuilt from it every render, so a tool flow
// split by text, a steer, an approval pause, an error or a reload still shows as one group
// per uninterrupted run of tools, in the right place.

const FAILED = new Set(["refused", "denied", "failed", "blocked", "skipped", "interrupted"]);

export function isToolEntry(entry) {
  return Boolean(entry) && !entry.kind;
}

/** [{type:"tools", key, entries}, {type:"text", content}, {type:"steer", content}] in order. */
export function traceSegments(trace) {
  const segments = [];
  let run = null;
  (Array.isArray(trace) ? trace : []).forEach((entry, index) => {
    if (isToolEntry(entry)) {
      if (!run) segments.push(run = { type: "tools", key: `g${index}`, entries: [] });
      run.entries.push(entry);
      return;
    }
    run = null;
    if ((entry.kind === "text" || entry.kind === "steer") && String(entry.content || "").trim()) {
      segments.push({ type: entry.kind, content: entry.content });
    }
  });
  return segments;
}

/** Running / failed / done for a group's status dot. */
export function groupState(entries) {
  if (entries.some((t) => !t.outcome || t.outcome === "running")) return "running";
  if (entries.some((t) => FAILED.has(t.outcome))) return "failed";
  return "done";
}

const FAMILIES = [
  ["files", /^(read_file|list_|file_|search_files|glob|grep|write_file|edit_file|delete_file)/],
  ["commands", /^(run_shell_command|run_privileged|shell_|terminal)/],
  ["web pages", /^web_/],
];

/** {total, families: [[label, count], ...]} for a group's one-line summary. */
export function groupCounts(entries) {
  const counts = new Map();
  for (const entry of entries) {
    const family = FAMILIES.find(([, re]) => re.test(entry.toolName || ""))?.[0] || "other";
    counts.set(family, (counts.get(family) || 0) + 1);
  }
  return { total: entries.length, families: [...counts.entries()].filter(([label]) => label !== "other") };
}

/** Ids of `steered` user messages already shown inline in their turn's trace, so they are not
 * drawn twice. Counted per text, within one turn (a non-steered user message starts a turn). */
export function steersShownInline(messages) {
  const hidden = new Set();
  let turn = [];
  const flush = () => {
    const inline = new Map();
    for (const msg of turn) {
      if (msg.role !== "assistant") continue;
      for (const entry of msg.toolActivity || []) {
        if (entry?.kind === "steer") inline.set(entry.content, (inline.get(entry.content) || 0) + 1);
      }
    }
    for (const msg of turn) {
      if (msg.role === "user" && msg.steered && inline.get(msg.content) > 0) {
        inline.set(msg.content, inline.get(msg.content) - 1);
        hidden.add(msg.id);
      }
    }
    turn = [];
  };
  for (const msg of messages || []) {
    if (msg.role === "user" && !msg.steered && !msg.steering) flush();
    turn.push(msg);
  }
  flush();
  return hidden;
}

/** The reply an approval answer continues. The server resumes the whole turn and
 * sends back its whole trace, so a turn keeps one reply bubble: the one paused on the card, else
 * the turn's last reply. A new bubble for the resumed half drew the turn's steer and withdrawn
 * step a second time (s09, 2026-12-09: the card answered after its reply had not been marked
 * paused). Null when the turn has no reply yet. */
export function resumeTarget(messages) {
  const list = messages || [];
  const paused = [...list].reverse().find((m) => m.role === "assistant" && m.awaitingApproval);
  if (paused) return paused;
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    if (m.role === "assistant") return m.error || m.stopped ? null : m;
    if ((m.role === "user" && !m.steered && !m.steering) || m.role === "voice_session") return null;
  }
  return null;
}

/** Live: before a tool starts or a steer lands, what the model has written so far becomes a
 * text entry, so the reply keeps the order the user saw it in (the server does the same). */
export function flushStreamingText(msg) {
  if (!msg) return;
  const text = msg.content || "";
  if (text.trim()) (msg.toolActivity ||= []).push({ kind: "text", content: text });
  msg.content = "";
}

/** A wake-up message ({reason, instruction}) or null. Trigger wake-ups arrive as
 * "[TRIGGER FIRED] <reason>\n\nYour instruction for this wake-up: \"...\""; job and
 * monitor wake-ups carry `wakeKind` on the stored message. */
export function isSubAgentReport(text) {
  return String(text || "").trimStart().startsWith("[SUB-AGENT EVENTS]");
}

export function wakeOf(msg) {
  if (!msg || msg.role !== "user") return null;
  const text = String(msg.content || "");
  // Helpers' reports are harness text for the model; the user sees that they reported, and the
  // Assistant's reply says what matters (they were drawn as the user's words, 2026-12-04).
  if (isSubAgentReport(text)) return { reason: "Your helpers reported back", instruction: "" };
  if (text.startsWith("[TRIGGER FIRED]")) {
    const body = text.slice("[TRIGGER FIRED]".length).trim();
    const quoted = body.match(/^([\s\S]*?)\n\nYour instruction for this wake-up: "([\s\S]*)"\s*$/u);
    return quoted ? { reason: quoted[1].trim(), instruction: quoted[2].trim() } : { reason: "", instruction: body };
  }
  // A turn continued after a restart -- the model-facing instruction is not for the user.
  if (msg.wakeKind === "approval") return { reason: "Continuing after the Assistant restarted", instruction: "" };
  if (msg.wakeKind && msg.wakeKind !== "user" && msg.wakeKind !== "subagent") return { reason: "", instruction: text.trim() };
  return null;
}
