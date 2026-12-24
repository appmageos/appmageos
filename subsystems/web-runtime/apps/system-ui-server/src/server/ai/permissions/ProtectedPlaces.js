// The places the Assistant treats as protected: credentials of other programs, and this OS's own
// secrets and Assistant-control files, which come from the registry their services write through
// (helpers/user-data-paths.js). The sandbox never mounts them (AgentSandbox.js), the file tools and the
// path gate (PathGate.js) ask the person, and the file index leaves them out.
import { realpath } from "node:fs/promises";
import path from "node:path";
import { protectedStorePlaces, protectedStores } from "../../helpers/user-data-paths.js";

/** Other programs' credentials, relative to the home folder. */
export const OTHER_PROGRAMS = Object.freeze([
  ".ssh", ".gnupg", ".local/share/keyrings", ".password-store", ".pki", ".netrc", ".git-credentials",
  ".aws", ".azure", ".kube", ".docker", ".npmrc", ".pypirc", ".cargo/credentials", ".cargo/credentials.toml",
  ".config/gh", ".config/hub", ".config/rclone", ".config/gcloud", ".claude/.credentials.json", ".claude.json", ".codex/auth.json", // protected-place: this list is the protection
  ".identity", ".identity-blob",
  ".mozilla", ".thunderbird", ".config/google-chrome", ".config/chromium", ".config/BraveSoftware", ".config/microsoft-edge",
  ".config/Signal", ".config/discord", ".config/Slack", ".config/Element", ".local/share/TelegramDesktop",
]);

const REFERENCE_HOME = "/home/_";
const relative = (kinds) => protectedStorePlaces(REFERENCE_HOME, { HOME: "/" })
  .filter((place) => kinds.includes(place.kind)).map((place) => path.relative(REFERENCE_HOME, place.path));

/** Masked in every sandbox and left out of every listing, relative to a home folder. */
export const ALWAYS_HIDDEN = Object.freeze([...OTHER_PROGRAMS, ...relative(["secret", "assistant-control", "private"])]);

/** Readable by the Assistant, changed by it only when the person says yes; read-only in the sandbox. */
export const INSTRUCTION_FILES = Object.freeze(relative(["instructions"]));

const within = (candidate, root) => candidate === root || candidate.startsWith(root === "/" ? "/" : `${root}/`);

/** Every protected place of a home folder: [{ path, kind, name }]. */
export function protectedPlaces(homeDir, env = process.env) {
  const home = path.resolve(homeDir || "/");
  return [
    ...OTHER_PROGRAMS.map((rel) => ({ path: path.join(home, rel), kind: "secret", name: rel })),
    ...protectedStorePlaces(home, env),
    // Rules an administrator sets for every account.
    { path: "/var/lib/appmage/ai-agent", kind: "assistant-control", name: "device-assistant" }, // protected-place: this list is the protection
    { path: "/run/appmage/oauth", kind: "secret", name: "oauth" },
  ];
}

/** The absolute places a sandbox masks and a listing leaves out. */
export const hiddenPlaces = (homeDir, env = process.env) => protectedPlaces(homeDir, env).filter((place) => place.kind !== "instructions").map((place) => place.path);

/** The strictest kind first: a file inside two places is held to the stricter one. */
const STRICTEST = ["assistant-control", "secret", "private", "instructions"];

/**
 * The protected place an absolute path is in, or null. With `containing`, also one it contains (a
 * search or a copy of a folder reaches what is inside it). `linked` is linkedPlaces()' answer.
 */
export function protectedAt(file, homeDir, { containing = false, env = process.env, linked = [] } = {}) {
  const at = path.resolve(file);
  const hits = [...protectedPlaces(homeDir, env), ...linked].filter((place) => within(at, place.path) || (containing && within(place.path, at)));
  return STRICTEST.map((kind) => hits.find((place) => place.kind === kind)).find(Boolean) || null;
}

/**
 * Where protected places really are, when a store (or a folder above it) is a link to another place: the
 * same entries as protectedPlaces(), for those only. The files are protected there too.
 */
export async function linkedPlaces(homeDir, env = process.env) {
  // With a home folder that is a link, also those that do not exist yet.
  const realHome = await realpath(homeDir).catch(() => homeDir);
  if (realHome !== path.resolve(homeDir)) return [...protectedPlaces(realHome, env), ...await linkedPlaces(realHome, env)];
  const places = await Promise.all(protectedPlaces(homeDir, env).map(async (place) => ({ ...place, real: await realpath(place.path).catch(() => null) })));
  return places.filter((place) => place.real && place.real !== place.path).map(({ real, ...place }) => ({ ...place, path: real }));
}

/** hiddenPlaces(), and where they really are. */
export async function hiddenPlacesNow(homeDir, env = process.env) {
  const linked = (await linkedPlaces(homeDir, env)).filter((place) => place.kind !== "instructions").map((place) => place.path);
  return [...new Set([...hiddenPlaces(homeDir, env), ...linked])];
}

/**
 * The protected places inside a folder that is searched, as globs from that folder ("/.ssh"). `folder` is where the folder
 * really is, and `linked` is linkedPlaces()' answer: through a link nothing would seem to be inside it. In a search
 * the person makes themselves (`byPerson`) their own mail, chats and the like are found.
 */
export function searchExclusions(folder, homeDir, env = process.env, { linked = [], byPerson = false } = {}) {
  const root = path.resolve(folder);
  const hidden = [...protectedPlaces(homeDir, env), ...linked].filter((place) => place.kind !== "instructions" && !(byPerson && place.kind === "private"));
  return [...new Set(hidden.map((place) => place.path))].filter((place) => place !== root && within(place, root))
    .map((place) => `/${path.relative(root, place).replace(/[*?[\]{}\\!]/gu, "\\$&")}`);
}

export { protectedStores };
