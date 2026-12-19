// The Assistant's opening line on a call (Assistant phone calls design §7,
// 2026-12-12): it says it is an AI assistant acting for the person, at the start, on every call it
// speaks on. The line is spoken by code before the model's first turn, so no prompt or caller can
// skip it. Turning it off is a per-line setting only (agentDisclosure: "off"), never per call by the
// Assistant and never at a caller's request. When the transcript is kept, the same sentence says so.

/** The name the Assistant gives for the person: their chosen nickname, else their first name. */
export function personName({ addressAs = null, user = null } = {}) {
  const mode = addressAs?.mode || "name";
  if (mode === "nickname" && addressAs?.nickname) return String(addressAs.nickname).trim();
  if (mode !== "name") return null; // they chose not to be called by a name
  const real = String(user?.gecos || "").split(",")[0].trim().split(/\s+/u)[0];
  const name = real || String(user?.username || "").trim();
  return name ? name[0].toUpperCase() + name.slice(1) : null;
}

/**
 * The opening line for `entry`: "outgoing" (it placed the call), "incoming" (it answered) or
 * "takeover" (the person handed it a call already under way). Null when the line's disclosure is off.
 */
export function disclosureLine({ entry = "outgoing", name = null, transcribed = false, setting = "on", customText = "" } = {}) {
  if (setting === "off") return null;
  const whose = name ? `${name}'s` : "an";
  const them = name || "them";
  const kept = transcribed ? ` This call is transcribed for ${them}.` : "";
  if (setting === "custom" && String(customText || "").trim()) return `${String(customText).trim()}${kept}`;
  if (entry === "incoming") return `Hi, you've reached ${name || "this number"}. I'm ${name ? "their" : "an"} AI assistant.${kept} Who's calling, please?`;
  if (entry === "takeover") return `Hi, this is ${whose} AI assistant. I'll take it from here.${kept}`;
  return `Hi, this is ${whose} AI assistant, calling on ${name ? "their" : "someone's"} behalf.${kept}`;
}
