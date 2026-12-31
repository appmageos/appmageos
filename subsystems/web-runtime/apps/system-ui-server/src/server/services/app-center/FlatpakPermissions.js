// What a Flatpak update may do that the installed version may not, read from the two metadata files
// (`flatpak info --show-metadata`; flatpak-metadata(5)). Anything this can't order counts as added, so that it asks.

const BUS_LEVELS = ["none", "see", "talk", "own"];
const BUS_GROUPS = ["Session Bus Policy", "System Bus Policy"];
// What the app is and is built from, and values it sees in its own sandbox.
const NOT_PERMISSIONS = /^(?:Application|Runtime|Build|Environment|ExtraData|Extra Data|Instance|ExtensionOf|Extension .+)$/u;
/** Lists that take something away: here a missing entry is the addition. */
const TAKES_AWAY = new Set(["USB Devices/hidden-devices"]);

/** "group/key" → value, for every permission group. Flatpak's reader ignores spaces before a line, so this does too. */
function permissions(metadata) {
  const found = new Map();
  let group = "";
  for (const raw of String(metadata).split(/\r?\n/u)) {
    const line = raw.trim();
    const [, name] = /^\[(.+)\]$/u.exec(line) || [];
    if (name) { group = name; continue; }
    const at = line.indexOf("=");
    if (at > 0 && !line.startsWith("#") && group && !NOT_PERMISSIONS.test(group)) found.set(`${group}/${line.slice(0, at).trim()}`, line.slice(at + 1).trim());
  }
  return found;
}

/** What an entry of a list is about: "!x11" and "if:x11:!has-wayland" are about x11, "home:ro" is about home. */
function subject(key, entry) {
  const name = /^if:([^:]+):/u.exec(entry)?.[1] ?? entry.replace(/^!/u, "");
  if (key === "filesystems") return name.replace(/:(?:ro|rw|create|reset)$/u, "");
  return name === "fallback-x11" ? "x11" : name; // x11 only without Wayland
}

/** Each subject of a list with its entries in their order: a later one can undo an earlier one. */
function subjects(key, value) {
  const found = new Map();
  for (const entry of String(value || "").split(";").filter(Boolean)) {
    const name = subject(key, entry);
    found.set(name, [...(found.get(name) || []), entry]);
  }
  return found;
}

const plain = entry => !entry.startsWith("!") && !entry.startsWith("if:");

/** Whether NEXT certainly gives no more than BEFORE, for one subject. */
function noMore(before, next) {
  if (before.join(";") === next.join(";")) return true;
  // Only the simple changes can be ordered: taken out, denied, or not mentioned any more.
  return before.every(plain) && (!next.length || (next.length === 1 && next[0].startsWith("!")));
}

function addedToList(name, key, before, next) {
  const [had, has] = TAKES_AWAY.has(name) ? [subjects(key, next), subjects(key, before)] : [subjects(key, before), subjects(key, next)];
  return [...new Set([...had.keys(), ...has.keys()])].filter(item => !noMore(had.get(item) || [], has.get(item) || [])).map(item => `${key}: ${item}`);
}

function addedToBus(group, had, has) {
  const names = map => [...map].filter(([name]) => name.startsWith(`${group}/`)).map(([name, value]) => [name.slice(group.length + 1), value]);
  const before = new Map(names(had)), next = new Map(names(has));
  const added = [...next].filter(([bus, value]) => {
    const level = BUS_LEVELS.indexOf(value);
    return level < 0 || level > Math.max(0, BUS_LEVELS.indexOf(before.get(bus)));
  }).map(([bus, value]) => `${bus}: ${value}`);
  // A name that had a rule of its own and now falls under "org.example.*" has that one's level; "org.example" does too.
  for (const [bus, value] of before) {
    if (next.has(bus)) continue;
    const wider = [...next].find(([other, level]) => other.endsWith(".*") && `${bus}.`.startsWith(other.slice(0, -1)) && BUS_LEVELS.indexOf(level) > BUS_LEVELS.indexOf(value));
    if (wider) added.push(`${bus}: ${wider[1]}`);
  }
  return added;
}

/** One line per addition, such as "filesystems: home" or "org.freedesktop.Flatpak: talk". */
export function addedPermissions(installed, next) {
  if (![installed, next].every(text => /^\s*\[Application\]/mu.test(text))) return ["unreadable"];
  const [had, has] = [permissions(installed), permissions(next)];
  const lists = [...new Set([...had.keys(), ...has.keys()])].filter(name => !BUS_GROUPS.includes(name.slice(0, name.indexOf("/"))));
  return [...lists.flatMap(name => addedToList(name, name.slice(name.indexOf("/") + 1), had.get(name), has.get(name))),
    ...BUS_GROUPS.flatMap(group => addedToBus(group, had, has))];
}
