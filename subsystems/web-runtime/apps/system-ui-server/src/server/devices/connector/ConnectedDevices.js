// The person's phone and other MageLink devices, as the Assistant uses them
// (first slice of the capability manifest, design magelink-connector-app.md §8.1).
//
// One manifest of what a connected device can do, with what works from this computer today.
// Everything the Assistant says about "my phone" comes from here and from live state:
//   - status: the devices on the account (AppMageAccountService.devices), online/last seen/battery,
//     what each can do now and what it cannot do yet, and what happened to the last items sent;
//   - send: a message or a question delivered to the person's own devices through the
//     notification router's `device` channel (MageLink push hints, DeviceChannel.js). The record
//     of that delivery (DeviceChannel.record) is the proof; nothing is claimed beyond it.
// The capabilities marked `now: false` need the MageLink phone app to offer them over the device
// channel. Until then the Assistant says exactly that and offers what works.

export const DEVICE_CAPABILITIES = Object.freeze([
  { id: "device.status", what: "online or not and when it was last seen; battery once the AppMage Link app reports it", now: true },
  { id: "device.notifications.post", what: "show a message on the phone or browser", now: true, command: "send" },
  { id: "device.ask", what: "ask the person a question on the phone; they answer in AppMage Link and the answer comes back to this conversation", now: true, command: "ask" },
  { id: "device.clipboard.read", what: "read the phone's clipboard", now: false },
  { id: "device.clipboard.write", what: "put text on the phone's clipboard", now: false },
  { id: "device.share.send", what: "send a file or link to the phone as a share", now: false },
  { id: "device.files.read", what: "read files on the phone", now: false },
  { id: "device.sms.read", what: "read the phone's text messages", now: false },
  { id: "device.sms.send", what: "send a text message from the phone", now: false },
  { id: "device.contacts.read", what: "search the phone's contacts", now: false },
  { id: "device.calls.log", what: "read the phone's recent calls", now: false },
  { id: "device.notifications.mirror", what: "show the phone's notifications here", now: false },
  { id: "device.location", what: "the phone's location", now: false },
  { id: "device.camera.capture", what: "take a photo with the phone", now: false },
  { id: "device.ring", what: "ring the phone to find it", now: false },
]);

const NOT_COMPUTER = (row) => row && row.kind !== "computer";
const OUTCOME_WORDS = {
  sent: "delivered to the portal, which woke the device", "no-device": "no device was there to wake", "not-joined": "this computer could not reach the AppMage Account",
  refused: "the AppMage Account refused it", retrying: "still trying", "gave-up": "not delivered after retries",
};

function ago(iso, now) {
  const ms = now - new Date(iso).getTime();
  if (!Number.isFinite(ms)) return null;
  const min = Math.round(ms / 60_000);
  if (min < 2) return "just now";
  if (min < 90) return `${min} minutes ago`;
  const h = Math.round(min / 60);
  if (h < 36) return `${h} hours ago`;
  return `${Math.round(h / 24)} days ago`;
}

/**
 * The device status the Assistant reads: phones and browsers on the account (computers are in
 * AppMageAccountRpc.devices), what works now and what does not yet, and the last sends.
 * @param {object} account  AppMageAccountService.devices() result (or an { ok: false } error)
 * @param {Array} sent      DeviceChannel.recent()
 */
export function deviceStatus(account, sent = [], { now = Date.now() } = {}) {
  const canNow = DEVICE_CAPABILITIES.filter((c) => c.now).map(({ id, what }) => ({ id, what }));
  const notYet = DEVICE_CAPABILITIES.filter((c) => !c.now).map(({ id, what }) => ({ id, what }));
  const rows = Array.isArray(account?.devices) ? account.devices.filter(NOT_COMPUTER) : [];
  const devices = rows.map((d) => ({
    id: d.id, name: d.name, kind: d.kind, online: Boolean(d.online), connectedHere: Boolean(d.connectedHere),
    lastSeen: d.lastSeen || null, battery: d.battery || null,
    can: canNow.map((c) => c.id),
  }));
  const signedIn = Boolean(account?.signedIn);
  const joined = Boolean(account?.joined);
  const reachable = devices.length > 0 && joined;
  let summary;
  if (account?.ok === false) summary = `Could not read the devices on the AppMage Account: ${account.error || "unknown error"}.`;
  else if (!signedIn) summary = "This computer is not signed in to an AppMage Account, so no phone is connected. Sign in (account sign-in), then sign in to the AppMage Link app on the phone.";
  else if (!devices.length) summary = "No phone or browser is connected to this AppMage Account yet. Sign in to the AppMage Link app on the phone with the same account to connect it.";
  else {
    summary = devices.map((d) => {
      const seen = d.online ? "online now" : d.lastSeen ? `offline, last seen ${ago(d.lastSeen, now)}` : "offline, never seen online here";
      const bat = d.battery ? `, battery ${d.battery.percent}%${d.battery.charging ? " and charging" : ""}` : ", battery not reported";
      return `${d.name} (${d.kind}): ${seen}${bat}`;
    }).join("; ") + ".";
    if (!joined) summary += " This computer is not joined to the account, so it cannot send to them.";
  }
  const last = (Array.isArray(sent) ? sent : []).slice(-5).reverse().map((e) => ({ ...e, said: OUTCOME_WORDS[e.outcome] || e.outcome }));
  return {
    ok: account?.ok !== false, signedIn, joined, phones: devices.length, online: devices.filter((d) => d.online).length,
    canSend: reachable, devices, canNow, notYet, sent: last, summary,
  };
}

/**
 * Sends a message or a question to the person's own devices through the router's device channel
 * and reports what really happened (the channel's record), never more.
 * @param {{ router: object, channel: object, account: () => Promise<object>, id?: () => string }} deps
 */
export async function sendToDevices({ router, channel, account }, { text, title = null, ask = false, urgent = false, threadId = null } = {}, { id = () => `device-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}` } = {}) {
  const body = String(text || "").replace(/\s+/gu, " ").trim();
  if (!body) return { ok: false, code: "INVALID_COMMAND_INPUT", error: "Say what to send." };
  const status = deviceStatus(await account().catch((error) => ({ ok: false, error: error?.message })), channel?.recent?.() || []);
  if (!status.ok) return { ok: false, code: "DEVICES_UNAVAILABLE", error: status.summary, status: status.summary };
  if (!status.signedIn || !status.phones) return { ok: false, code: "NO_DEVICE", error: status.summary, status: status.summary, sent: false };
  if (!status.joined) return { ok: false, code: "NOT_JOINED", error: status.summary, status: status.summary, sent: false };
  if (!router || !channel) return { ok: false, code: "NO_CHANNEL", error: "The device channel is not available in this session." };
  const itemId = id();
  const kind = ask ? "question" : "message";
  const routed = await router.route({ id: itemId, kind, threadId, title: title ? String(title).slice(0, 120) : null, text: body.slice(0, 300), urgency: urgent ? "urgent" : "normal", channels: ["device"] });
  const record = channel.record(itemId);
  const outcome = record?.outcome || (routed?.delivered?.includes("device") ? "retrying" : "not-sent");
  const sent = outcome === "sent";
  const offline = status.devices.filter((d) => !d.online).map((d) => d.name);
  const note = sent
    ? `${ask ? "Asked" : "Sent"} on ${status.devices.map((d) => d.name).join(", ")}${record.devices != null ? ` (${record.devices} woken)` : ""}.${offline.length === status.devices.length ? " The device is offline now, so it shows when it next connects." : ""}${ask ? " Their answer comes back to this conversation when they reply in AppMage Link." : ""}`
    : `Not delivered: ${OUTCOME_WORDS[outcome] || outcome}.`;
  return { ok: sent, verified: sent, ...(sent ? {} : { code: "NOT_DELIVERED", error: note }), id: itemId, kind, outcome, devices: record?.devices ?? null, note, status: status.summary };
}
