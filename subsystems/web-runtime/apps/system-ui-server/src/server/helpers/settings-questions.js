// The sentences on the cards of Settings' actions that ask a person each time (`says` of asksPerson, core/asks-person.js):
// exactly what will happen, and to what, by its own name. They only read. A target that isn't there is refused, so nobody
// is asked about nothing. Names come from other people and devices: they stand in quotes, on one line, and are cut.
// `t` translates (desktop/serverText.js). Why nobody was asked is for the Assistant to read, so it stays English.
import { APP_PERMISSIONS, normalizeRequested } from "../permissions/AppPermissions.js";
import { permissionGate } from "../permissions/PermissionGate.js";
import { isDeepStrictEqual } from "node:util";
import { normalizeProfile } from "../ai/permissions/PermissionProfiles.js";

/** In quotes on one line; what is cut says so. */
function quoted(text, most) {
  const line = String(text ?? "").replace(/[\p{C}\s"“”]+/gu, " ").trim();
  return `"${line.length > most ? `${line.slice(0, most)}…` : line}"`;
}
export const named = (text) => quoted(text, 80);
const gone = (what) => ({ refused: `${what} was not found, so nobody was asked and nothing was done. Look it up again.` });
const size = (bytes) => (bytes >= 1e12 ? `${(bytes / 1e12).toFixed(1)} TB` : bytes >= 1e9 ? `${Math.round(bytes / 1e9)} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`);

// --- sync across the person's computers ---
const sync = async (server) => await server.getService("AccountSyncService");
async function requestOf({ computerId, requestId }, server) {
  const { requests = [] } = await (await sync(server)).keyRequests();
  return requests.find((one) => one.computerId === computerId && (!requestId || one.requestId === requestId)) || null;
}
export async function approveKeyRequest(input, server, t) {
  const request = await requestOf(input, server);
  return request ? t("Allow {computer} to sync? It then reads everything you sync. Say yes only if it shows the code {code}.", { computer: named(request.computer), code: named(request.checkCode) }) : gone("This request");
}
export async function declineKeyRequest(input, server, t) {
  const request = await requestOf(input, server);
  return request ? t("Refuse {computer}, which asks to sync with your account?", { computer: named(request.computer) }) : gone("This request");
}
export async function removeComputer({ computerId }, server, t) {
  const computer = ((await (await sync(server)).computers()).computers || []).find((one) => one.id === computerId);
  return computer ? t("Remove {computer} from sync? Your other computers get a new key, and it can no longer read what syncs. Its own files stay on it.", { computer: named(computer.name) }) : gone("This computer");
}
export const requestKey = (_input, _server, t) => t("Ask your other computers to let this one sync? They show a code, and you allow it there.");
export const checkKeyGrant = (_input, _server, t) => t("Take the sync key, if another computer of yours has allowed this one?");
export const startOver = (_input, _server, t) => t("Start sync over with a new key? What was synced is forgotten at your account, and your other computers need the new recovery code.");
export const wifiAutoJoin = ({ on }, _server, t) => (on ? t("Let this computer join the Wi-Fi networks of your other computers by itself?") : t("No longer join the Wi-Fi networks of your other computers by itself?"));
export const joinSyncedWifi = ({ ssid }, _server, t) => t("Join the Wi-Fi network {network} with the password another computer of yours synced?", { network: named(ssid) });

// --- paired devices ---
export async function deviceMay({ deviceId, use, setting }, server, t) {
  const device = ((await (await server.getService("DeviceTrustService")).list()).devices || []).find((one) => one.deviceId === deviceId && one.state === "trusted");
  if (!device) return gone("This device");
  const who = { device: named(device.name) };
  if (use === "desktop") {
    return setting === "allow" ? t("Let {device} see and control this computer's desktop without asking you?", who)
      : setting === "ask" ? t("Let {device} see and control this computer's desktop only after asking you here each time?", who)
        : t("No longer let {device} see and control this computer's desktop? What it has open now ends at once.", who);
  }
  if (use !== "assistant") throw new Error(`no sentence for ${use}`); // then nobody is asked and nothing is done
  return setting === "allow" ? t("Let {device} use the Assistant of this computer without asking you?", who)
    : setting === "ask" ? t("Let {device} use the Assistant of this computer only after asking you here each time?", who)
      : t("No longer let {device} use the Assistant of this computer? What it has open now ends at once.", who);
}
export const newDevices = ({ policy }, _server, t) => (policy === "my-logins"
  ? t("Allow new devices without asking, for everything, when they are signed in with an AppMage Account that is also signed in here?")
  : t("Ask on this screen about each new device that wants to connect?"));
export const unknownDevices = ({ setting }, _server, t) => (setting === "allow" ? t("Let a remote desktop open without asking you, also from a device this computer doesn't know?")
  : setting === "ask" ? t("Ask you here each time a device this computer doesn't know wants a remote desktop?")
    : t("Refuse every remote desktop from a device this computer doesn't know?"));

// --- installed apps and web sites ---
const appOf = (id) => { const app = permissionGate.describe(id); return app ? named(app.name || id) : null; };
function permissionWords(permission, t) {
  const [{ permission: name, scope }] = normalizeRequested([permission]);
  return `${named(t(APP_PERMISSIONS[name]?.label || name))}${scope ? ` (${named(scope)})` : ""}`;
}
export async function grantPermission({ appId, permission }, _server, t) {
  await permissionGate.load();
  const app = appOf(appId);
  return app ? t("Allow the app {app}: {permission}?", { app, permission: permissionWords(permission, t) }) : gone("This app");
}
export async function revokePermission({ appId, permission }, _server, t) {
  await permissionGate.load();
  const app = appOf(appId);
  return app ? t("Take this permission back from the app {app}: {permission}?", { app, permission: permissionWords(permission, t) }) : gone("This app");
}
export async function forgetFile({ appId, path }, _server, t) {
  await permissionGate.load();
  const app = appOf(appId);
  if (!app) return gone("This app");
  return path ? t("Take {file} back from the app {app}? It can't open it any more; the file itself stays.", { file: named(path), app })
    : t("Take all the files and folders you picked back from the app {app}? They stay where they are.", { app });
}
export const forgetSite = ({ origin, kind }, _server, t) => (kind
  ? t("Forget the choice {choice} for the web site {site}? It asks again next time.", { choice: named(kind), site: named(origin) })
  : t("Forget all your choices for the web site {site}? It asks again next time.", { site: named(origin) }));

// --- drives ---
const disks = async (server) => (await server.getService("DiskService")).inventory(false);
/** A drive by its maker, size and what is on it: names and open places of everything on it. */
function driveWords(device, devices, t) {
  const family = new Set([device.kernelName]);
  for (let before = 0; before !== family.size;) { before = family.size; for (const one of devices) if (family.has(one.parentKernelName)) family.add(one.kernelName); }
  const parts = devices.filter((one) => family.has(one.kernelName));
  const labels = [...new Set(parts.map((one) => one.filesystem?.label).filter(Boolean))].map(named);
  const kinds = [...new Set(parts.map((one) => one.filesystem?.type).filter(Boolean))];
  const open = [...new Set(parts.flatMap((one) => one.mountpoints || []))].map(named);
  return { name: `${named([device.vendor, device.model].filter(Boolean).join(" ") || device.name || device.kernelName)}, ${size(device.sizeBytes || 0)} (${device.path || device.kernelName})`,
    holds: [labels.length ? t("It holds {names}.", { names: labels.join(", ") }) : kinds.length ? t("It holds data ({kinds}) without a name.", { kinds: kinds.join(", ") }) : t("No file system was found on it."),
      open.length ? t("It is open at {places}.", { places: open.join(", ") }) : ""].filter(Boolean).join(" ") };
}
const deviceOf = (devices, id) => devices.find((one) => [one.deviceId, one.kernelName, one.path].includes(id));
export async function formatDrive({ deviceId, filesystem, label }, server, t) {
  const { devices = [] } = (await disks(server)) || {};
  const device = deviceOf(devices, deviceId);
  if (!device) return gone("This drive");
  const { name, holds } = driveWords(device, devices, t);
  return [t("Erase the drive {drive}?", { drive: name }), holds, t("Everything on it is lost for good. It is then empty, named {name} ({kind}).", { name: named(label), kind: filesystem })].join(" ");
}
export async function changePool(input, server, t) {
  const { devices = [] } = (await disks(server)) || {};
  const words = (id) => { const device = deviceOf(devices, id); return device ? driveWords(device, devices, t) : null; };
  if (input.action === "scrub") return t("Read the whole storage pool and repair what it can? It takes long and the computer is slower meanwhile.");
  if (input.action === "balance") return t("Spread the data evenly over the drives of the storage pool? It takes long and the computer is slower meanwhile.");
  if (input.action === "grow") return t("Let the storage pool use all the space its drives have?");
  const target = words(input.action === "replace" ? input.targetDeviceId : input.deviceId ?? input.sourceDeviceId);
  if (input.action === "add") return target ? [t("Add the drive {drive} to the storage pool?", { drive: target.name }), target.holds, t("Everything on it is lost for good.")].join(" ") : gone("This drive");
  if (input.action === "remove") return target ? t("Take the drive {drive} out of the storage pool? Its data moves to the other drives first.", { drive: target.name }) : gone("This drive");
  const old = words(input.sourceDeviceId);
  if (!target || (!old && !input.deviceNumber)) return gone("This drive");
  return [old ? t("Replace the drive {old} of the storage pool by {new}?", { old: old.name, new: target.name }) : t("Replace drive number {number} of the storage pool by {new}?", { number: input.deviceNumber, new: target.name }),
    target.holds, t("Everything on the new one is lost for good.")].join(" ");
}
export async function eraseKeptAccount({ target }, server, t) {
  const { accounts = [] } = await (await server.getService("DiskService")).listKeptAccounts();
  const kept = accounts.find((one) => one.target === target);
  if (!kept) return gone("The data of this deleted account");
  const about = [kept.createdAt ? t("deleted on {date}", { date: new Date(kept.createdAt).toISOString().slice(0, 10) }) : "", kept.bytes ? size(kept.bytes) : ""].filter(Boolean).join(", ");
  const account = `${kept.username ? named(kept.username) : t("without a name")}${about ? ` (${about})` : ""}`;
  return t("Erase what was kept of the deleted account {account}? Its files, Boxes and app data are lost for good.", { account });
}
export async function clearAccountCache({ uid }, server, t) {
  const user = (await (await server.getService("HomedUserService")).list()).find((one) => Number(one.uid) === uid);
  return user ? t("Clear the whole cache of the account {account}? Its files stay; its programs start slower once.", { account: named(user.username || user.name) }) : gone("This account");
}
export async function removeDriveAnyway({ driveId }, server, t) {
  const drive = await (await server.getService("StorageAccountService")).getDrive(driveId).catch(() => null);
  return drive ? t("Remove the Cloud Drive {drive} now? Its files that are not uploaded yet are lost for good.", { drive: named(drive.label || drive.name || drive.mountName) }) : gone("This Cloud Drive");
}
export const releaseRestore = ({ mode }, _server, t) => (mode === "replace"
  ? t("Put the restored files at their original places? Each file they replace is kept in a new Restored folder in the home.")
  : t("Put the restored files in a new Restored folder in the home? Nothing in the home is overwritten."));
export const unlockAtStartup = (_input, _server, t) => t("Let this computer's drive unlock by itself at startup again?");

// --- accounts of this computer ---
export const accountList = (_input, _server, t) => t("Is no online account missing from the list? Those that aren't in it count as removed, and what they had saved here goes.");
export const homeLimit = ({ username, bytes }, _server, t) => (bytes ? t("Limit the home folder of the account {account} to {size}?", { account: named(username), size: size(bytes) })
  : t("Let the home folder of the account {account} use as much of the drive as there is?", { account: named(username) }));
export async function removePhoto(input, server, t) {
  if (input?.uid === undefined) return t("Take your photo off the sign-in screen?");
  const user = (await (await server.getService("HomedUserService")).list()).find((one) => Number(one.uid) === input.uid);
  return user ? t("Take the photo of the account {account} off the sign-in screen?", { account: named(user.username || user.name) }) : gone("This account");
}
export const portal = ({ url }, _server, t) => (url ? t("Connect this computer to the AppMage server at {address} instead of the usual one? Your account, sync, store and updates then go through it.", { address: named(url) })
  : t("Connect this computer to the usual AppMage server again?"));
export const whereItIs = (_input, _server, t) => t("Look up on the internet roughly where this computer is, to suggest a time zone?");

// --- what the Assistant may do ---
const riskWords = (risk, t) => ({ read: t("whatever only reads"), "local-write": t("whatever changes something on this computer"), outward: t("whatever sends to others"), destructive: t("whatever deletes things for good"), privileged: t("whatever works as administrator") })[risk] || named(risk);
const NETWORK = { none: 0, allowlist: 1, all: 2 };
// A rule for one exact line, or for one folder, is another rule than the same words with a * or for every folder.
const ruleKey = (rule) => JSON.stringify([rule.kind, rule.pattern, rule.action, rule.scope || "sandboxed", rule.exact === true, rule.folder || null]);
function ruleWords(rule, t) {
  const what = { what: quoted(rule.pattern, 500) };
  let words = { command: () => t("the command {what}", what), fileRead: () => t("reading {what}", what), fileWrite: () => t("writing {what}", what), rpc: () => t("the action {what}", what),
    url: () => t("the address {what}", what), app: () => t("the app {what}", what), secret: () => t("the saved secret {what}", what) }[rule.kind]?.() || `${named(rule.kind)} ${what.what}`;
  if (rule.exact) words = t("{thing}, word for word", { thing: words });
  if (rule.folder) words = t("{thing}, only in the folder {folder}", { thing: words, folder: quoted(rule.folder, 4096) });
  return rule.scope === "unsandboxed" ? `${words} (${t("outside the sandbox")})` : rule.scope === "privileged" ? `${words} (${t("as administrator")})` : words;
}
const RISKS = ["read", "local-write", "outward", "destructive", "privileged"];
const kindWords = (category, t) => t("everything of the kind {kind}", { kind: named(category) });
const kindsOf = (...sides) => [...new Set(sides.flatMap((side) => Object.keys(side.fallback)))];
/** What a profile leaves out counts as what it then does: both sides are compared as they are stored and applied. */
const asApplied = (before, after) => [normalizeProfile(before), normalizeProfile(after)];

/** What the second profile lets the Assistant do that the first one asked about or refused. */
export function loosened(first, second, t) {
  const [before, after] = asApplied(first, second), out = [];
  const generally = (thing) => t("{thing}, where the general setting allows it", { thing });
  for (const risk of RISKS) if (after.riskDefaults[risk] === "allow" && before.riskDefaults[risk] !== "allow") out.push(riskWords(risk, t));
  for (const kind of kindsOf(before, after)) {
    const was = before.fallback[kind], now = after.fallback[kind];
    if (now === "allow" && was !== "allow") out.push(kindWords(kind, t));
    else if (!now && was && was !== "allow") out.push(generally(kindWords(kind, t)));
  }
  const had = new Set(before.rules.map(ruleKey)), has = new Set(after.rules.map(ruleKey));
  for (const rule of after.rules) if (rule.action === "allow" && !had.has(ruleKey(rule))) out.push(ruleWords(rule, t));
  for (const rule of before.rules) {
    if (rule.action === "allow" || has.has(ruleKey(rule))) continue;
    out.push(rule.action === "deny" ? t("{thing}, which was refused by a rule of its own", { thing: ruleWords(rule, t) }) : t("{thing}, which was asked about by a rule of its own", { thing: ruleWords(rule, t) }));
  }
  const order = (profile, other) => profile.rules.map(ruleKey).filter((key) => other.has(key)).join();
  if (order(before, has) !== order(after, had)) out.push(t("whatever the new order of its rules lets through first"));
  if (NETWORK[after.sandbox.network] > NETWORK[before.sandbox.network]) out.push(after.sandbox.network === "all" ? t("every address on the internet for its commands") : t("some addresses on the internet for its commands"));
  for (const host of after.sandbox.hosts) if (!before.sandbox.hosts.includes(host)) out.push(t("the address {what} for its commands", { what: quoted(host, 253) }));
  if (after.useSavedPasswords && !before.useSavedPasswords) out.push(t("filling in your saved passwords"));
  if (after.web.enabled && !before.web.enabled) out.push(t("the web"));
  const was = before.memory.crossConversation, now = after.memory.crossConversation, others = () => t("what you said in other conversations");
  if (now === "on" && was !== "on") out.push(others());
  else if (now === "inherit" && was === "off") out.push(generally(others()));
  return out;
}

/** Everything else that is different: what gets stricter, and what decides nothing. */
function changedBesides(first, second, t) {
  const [before, after] = asApplied(first, second), out = [];
  const said = { allow: () => t("allowed"), ask: () => t("asks first"), deny: () => t("refused"), general: () => t("as in the general setting"), none: () => t("no rule of its own") };
  const change = (thing, was, now) => out.push(t("{thing}: {now} (before: {before})", { thing, now: said[now](), before: said[was]() }));
  for (const risk of RISKS) { const was = before.riskDefaults[risk], now = after.riskDefaults[risk]; if (was !== now && now !== "allow") change(riskWords(risk, t), was, now); }
  for (const kind of kindsOf(before, after)) {
    const was = before.fallback[kind] || "general", now = after.fallback[kind] || "general";
    if (was !== now && now !== "allow" && !(now === "general" && was !== "allow")) change(kindWords(kind, t), was, now);
  }
  const had = new Set(before.rules.map(ruleKey)), has = new Set(after.rules.map(ruleKey));
  for (const rule of after.rules) if (rule.action !== "allow" && !had.has(ruleKey(rule))) change(ruleWords(rule, t), "none", rule.action);
  for (const rule of before.rules) if (rule.action === "allow" && !has.has(ruleKey(rule))) change(ruleWords(rule, t), "allow", "none");
  if (NETWORK[after.sandbox.network] < NETWORK[before.sandbox.network]) out.push(t("less of the internet for its commands"));
  for (const host of before.sandbox.hosts) if (!after.sandbox.hosts.includes(host)) change(t("the address {what} for its commands", { what: quoted(host, 253) }), "allow", "none");
  if (before.useSavedPasswords && !after.useSavedPasswords) change(t("filling in your saved passwords"), "allow", "ask");
  if (before.web.enabled && !after.web.enabled) change(t("the web"), "allow", "deny");
  const memory = { on: "allow", off: "deny", inherit: "general" }, was = before.memory.crossConversation, now = after.memory.crossConversation;
  if (was !== now && now !== "on" && !(now === "inherit" && was === "off")) change(t("what you said in other conversations"), memory[was], memory[now]);
  if (!isDeepStrictEqual(before.approvalTimeouts, after.approvalTimeouts)) out.push(t("how long it waits for your answer in Auto"));
  if (before.id === after.id) { // the same profile saved again; another profile is named in the question itself
    if (before.name !== after.name) out.push(t("its name: {name}", { name: named(after.name) }));
    if (before.description !== after.description) out.push(t("its description"));
  }
  const rest = ({ id, name, description, version, ...profile }) => profile;
  if (!out.length && !loosened(first, second, t).length && !isDeepStrictEqual(rest(before), rest(after))) out.push(t("notes and other details of its rules"));
  return out;
}
const SHOWN = 20;
/** What will no longer be asked, always in full, then what else changes. "Nothing" only when no difference is left. */
function whatChanges(before, after, t) {
  const list = loosened(before, after, t), besides = changedBesides(before, after, t);
  const lines = besides.length > SHOWN ? [...besides.slice(0, SHOWN), t("and {count} more", { count: besides.length - SHOWN })] : besides;
  return [list.length ? `${t("The Assistant will no longer ask you about:")}\n- ${list.join("\n- ")}` : "",
    lines.length ? `${t("What changes:")}\n- ${lines.join("\n- ")}` : ""].filter(Boolean).join("\n") || t("Nothing changes in what the Assistant may do.");
}
const assistant = async (server) => await server.getService("AIAgentService");
const profiles = async (server) => (await assistant(server)).listPermissionProfiles();

export async function saveProfile({ profile }, server, t) {
  try { normalizeProfile(profile); } catch (error) { return { refused: `This profile can't be saved, so nobody was asked: ${error.message}` }; }
  const { defaultId, profiles: all } = await profiles(server);
  const old = all.find((one) => one.id === profile.id);
  if (old) return `${t("Change your permission profile {profile}?", { profile: named(old.name) })} ${whatChanges(old, profile, t)}`;
  const change = whatChanges(all.find((one) => one.id === defaultId), profile, t);
  return `${t("Make a new permission profile {profile}? Compared with your default one:", { profile: named(profile.name) })} ${change}\n${t("It counts only where it is chosen.")}`;
}
export async function copyProfile({ id, name }, server, t) {
  const profile = (await profiles(server)).profiles.find((one) => one.id === id);
  if (!profile) return gone("This permission profile");
  return name ? t("Copy the permission profile {profile} as {name}? The copy counts only where it is chosen.", { profile: named(profile.name), name: named(name) })
    : t("Copy the permission profile {profile}? The copy counts only where it is chosen.", { profile: named(profile.name) });
}
export async function deleteProfile({ id }, server, t) {
  const { defaultId, profiles: all } = await profiles(server);
  const profile = all.find((one) => one.id === id);
  if (!profile) return gone("This permission profile");
  if (defaultId !== id) return t("Delete your permission profile {profile}? Conversations that use it keep their copy.", { profile: named(profile.name) });
  return `${t("Delete your permission profile {profile}? New conversations then use the built-in Default one.", { profile: named(profile.name) })} ${whatChanges(profile, all.find((one) => one.id === "default"), t)}`;
}
export async function defaultProfile({ id }, server, t) {
  const { defaultId, profiles: all } = await profiles(server);
  const profile = all.find((one) => one.id === id);
  return profile ? `${t("Start new conversations with the permission profile {profile}?", { profile: named(profile.name) })} ${whatChanges(all.find((one) => one.id === defaultId), profile, t)}` : gone("This permission profile");
}

/** One conversation of this person: its name on the card, and what counts in it now. Null when there is none. */
async function conversationOf(threadId, server) {
  const service = await assistant(server), title = await service.conversationTitle(threadId);
  return title === null ? null : { name: named(title), now: await service.getThreadPermissionState(threadId) };
}
export async function conversationProfile({ threadId, profileId }, server, t) {
  const conversation = await conversationOf(threadId, server);
  if (!conversation) return gone("This conversation");
  const profile = (await profiles(server)).profiles.find((one) => one.id === profileId);
  if (!profile) return gone("This permission profile");
  return `${t("Use the permission profile {profile} in the conversation {conversation}?", { profile: named(profile.name), conversation: conversation.name })} ${whatChanges(conversation.now.profile, profile, t)}`;
}
export async function conversationMode({ threadId, mode }, server, t) {
  const conversation = await conversationOf(threadId, server);
  if (!conversation) return gone("This conversation");
  const name = { conversation: conversation.name };
  if (mode === "auto") return t("Switch the conversation {conversation} to Auto? The Assistant will no longer ask you about what its profile leaves open: a reviewer model decides in your place. Risky actions still ask you.", name);
  if (mode === "assisted") return t("Switch the conversation {conversation} to Ask first? The Assistant asks you before anything its profile doesn't allow.", name);
  return t("Switch the conversation {conversation} to Locked? The Assistant then does only what its profile allows and refuses the rest without asking you. Only you can switch it back.", name);
}

export async function assistantCalls({ accountId, mayCall, answers }, server, t) {
  let line = null;
  try { line = (await server.getService("UserAccountService")).getAccount(accountId); } catch { /* it isn't there, or isn't this person's */ }
  if (!line) return gone("This phone line");
  const answering = { human: () => t("Only you answer its calls."), "manual-agent": () => t("The Assistant answers its calls after asking you."),
    "agent-if-unanswered": () => t("The Assistant answers calls that you don't take, without asking you."), "agent-auto": () => t("The Assistant answers every call at once, without asking you.") }[answers];
  return [t("Change what the Assistant may do with the phone line {line}?", { line: named(line.label || line.displayName || line.username) }),
    mayCall === undefined ? "" : mayCall ? t("It may make calls with it.") : t("It may no longer make calls with it."), answering?.() || ""].filter(Boolean).join(" ");
}
export async function ownReview({ reviewer, askPasswordEveryTime }, server, t) {
  const out = [];
  if (reviewer) {
    const { groups = [] } = await (await assistant(server)).listModelChoices("chat");
    const known = groups.some((group) => (!reviewer.backendId || group.id === reviewer.backendId) && (group.models || []).some((one) => (one.id || one.model) === reviewer.model));
    if (!known) return gone("This model");
    out.push(t("Let the model {model} answer the Assistant's requests in your place in auto mode?", { model: named(reviewer.model) }));
  } else if (reviewer === null) out.push(t("Let the conversation's own model answer the Assistant's requests in your place in auto mode?"));
  if (askPasswordEveryTime === true) out.push(t("Ask for your password at every administrator command of the Assistant?"));
  if (askPasswordEveryTime === false) out.push(t("No longer ask for your password at every administrator command of the Assistant? One password then covers those that follow for a while."));
  return out.join(" ");
}
