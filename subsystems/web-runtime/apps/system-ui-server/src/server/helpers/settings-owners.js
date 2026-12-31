// A settings group whose values in use are kept by a service of its own; the group's file only mirrors them for the pages.
// Undo compares with the owner's values, writes through the owner and reads them back from it. Every other group is its file.
import { isDeepStrictEqual } from "node:util";
import { loosensTheRules } from "../ai/UserAiSettingsStore.js";
import { undoPatch } from "./settings-history.js";

export const SETTINGS_OWNERS = Object.freeze({
  ai: {
    service: "AIAgentService",
    read: (service, user) => service.settingsStore.read(user),
    write: (service, patch, user) => service.saveAgentSettings(patch, { user }),
    /** Loosening what the Assistant may do is said in a window, never put back by an undo. */
    personOnly: (key, value) => loosensTheRules({ [key]: value }),
  },
});

const plain = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
/** The owner lays an object over the one it has, so what came later is named as gone. */
const instead = (value, current) => (isObject(value) && isObject(current)
  ? { ...Object.fromEntries(Object.keys(current).filter((key) => !Object.hasOwn(value, key)).map((key) => [key, undefined])), ...value } : value);

/** @returns {Promise<{ restored: object[], skipped: object[], verified: boolean, personOnly: boolean }>} */
export async function undoInOwner(owner, service, entry, user) {
  const current = plain(await owner.read(service, user));
  const { restored: found, skipped } = undoPatch(entry, current);
  const valueOf = ({ key }) => entry.changes.find((change) => change.key === key).from; // undefined: it had none
  const kept = found.filter((one) => owner.personOnly(one.key, valueOf(one)));
  const restored = found.filter((one) => !kept.includes(one));
  for (const { key, label } of kept) skipped.push({ key, label, reason: "only the person chooses this, in Settings" });
  if (!restored.length) return { restored, skipped, verified: false, personOnly: kept.length > 0 };
  await owner.write(service, Object.fromEntries(restored.map((one) => [one.key, instead(valueOf(one), current[one.key])])), user);
  const after = plain(await owner.read(service, user));
  const verified = restored.every((one) => {
    const value = valueOf(one);
    return value === undefined ? !isDeepStrictEqual(after[one.key], current[one.key]) : isDeepStrictEqual(after[one.key], value);
  });
  return { restored, skipped, verified, personOnly: false };
}
