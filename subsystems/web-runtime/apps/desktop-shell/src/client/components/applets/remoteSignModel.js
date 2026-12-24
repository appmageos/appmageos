// The words of the sign that a remote session is open. Not known whether somebody watches: it says "open", never
// "nobody is watching".
const WORDS = {
  shadow: { yes: "Someone is watching this screen from another device", no: "This screen is shared; nobody is watching now", open: "This screen is shared with another device" },
  input: { yes: "Another device controls this computer as a touchpad and keyboard", open: "Another device may control this computer as a touchpad and keyboard" },
  virtual: { yes: "Your remote desktop is open and in use", no: "Your remote desktop is open; nobody is using it now", open: "Your remote desktop is open" },
};

export const watched = (sessions) => sessions.some((session) => session.viewer === "yes");

export function describe(session, t) {
  const words = WORDS[session?.mode] || WORDS.shadow;
  return t(words[session?.viewer] || words.open);
}

/** One line for all: one that somebody watches before the others. */
export function summary(sessions, t) {
  const first = sessions.find((session) => session.viewer === "yes") || sessions[0];
  return first ? describe(first, t) : "";
}

/** The line on the login screen, for {showing, kind}. */
export function loginWords(sign, t) {
  if (sign?.showing !== true) return "";
  return t(sign.kind === "control" ? "This screen is shared with another device, which can also control it" : "This screen is shared with another device");
}

const local = (value) => new Date(value).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });

export function question(sessions, t, time = local) {
  const lines = sessions.map((session) => {
    const since = Number.isFinite(Date.parse(session.createdAt)) ? ` (${t("since {time}", { time: time(session.createdAt) })})` : "";
    return `${describe(session, t)}${since}`;
  });
  const list = lines.length > 1 ? lines.map((line) => `• ${line}`).join("\n") : lines.join("");
  const closes = sessions.some((session) => session.mode === "virtual") ? `\n\n${t("Ending the remote desktop closes the programs that run in it.")}` : "";
  return `${list}${closes}`;
}
