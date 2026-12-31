// Tries the settings of a job list on a running system: another value is set the Assistant's way, read back from what is
// stored, and the group is put back as it was. Used by part-c-cases.js.
import assert from "node:assert/strict";

/** Settings that would start a download, hide the screen's content for good, or need hardware: not switched by a script. */
export const NOT_SWITCHED = {
  "accessibility-live-captions": "Turning it on starts speech recognition and may download a model",
  "accessibility-live-captions-source": "Changing it restarts speech recognition",
};

/** A value that differs from the one now, so that reading it back proves something. */
export function anotherValue({ value, type, values, min, max }, wanted) {
  if (JSON.stringify(value) !== JSON.stringify(wanted)) return wanted;
  if (type === "boolean" || typeof wanted === "boolean") return !wanted;
  if (values) return values.find((item) => item !== value);
  if (typeof value === "number") return value + 1 <= (max ?? Infinity) ? value + 1 : value - 1;
  throw new Error("No other value is known");
}

const read = (app, name) => app.rpc("OSConfigurationRpc.getSettings", { name });

/** Before the first change of a group: how to put it back at the end, whatever happens in between. */
export async function keepGroup(app, name, kept) {
  if (kept.has(name)) return;
  const before = await read(app, name);
  kept.set(name, before);
  app.cleanup(async () => {
    await app.rpc("OSConfigurationRpc.saveSettings", { name, settings: before });
    const after = await read(app, name);
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) assert.deepEqual(after[key], before[key], `${name}.${key} was not put back`);
  });
}

/** One setting by its key: changed, answered as verified, stored. */
export async function trySetting(app, { group, key, value }, kept) {
  await keepGroup(app, group, kept);
  const now = await app.rpc("OSConfigurationRpc.getSetting", { group, key });
  const next = anotherValue(now, value);
  const answer = await app.rpc("OSConfigurationRpc.setSetting", { group, key, value: next });
  assert.equal(answer.ok, true, answer.error);
  const stored = (await read(app, group))[key];
  // Back at once, not only at the end: a script that is stopped halfway must not leave a short sleep time or no lock behind.
  if (now.value !== null) await app.rpc("OSConfigurationRpc.setSetting", { group, key, value: now.value });
  assert.deepEqual(stored, next, `${group}.${key} is not stored`);
  return next;
}

/** Why a setting can't be changed on this machine, in the system's own words; null when it can. The value stays as it is. */
export async function unavailable(app, { group, key }) {
  const { value } = await app.rpc("OSConfigurationRpc.getSetting", { group, key });
  if (value === null) return null;
  const answer = await app.rpc("OSConfigurationRpc.setSetting", { group, key, value });
  return answer.code === "NOT_AVAILABLE_HERE" ? answer.error || answer.reason : null;
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** WANTED, or something else of its kind when it is there already: reading back an unchanged value proves nothing. */
function differing(now, wanted) {
  if (!same(now, wanted)) return wanted;
  if (typeof wanted === "boolean") return !wanted;
  if (typeof wanted === "number") return wanted + 1;
  if (Array.isArray(wanted)) return wanted.slice(1);
  return now;
}

/** Keys of a group that has no setting by key: read, changed, saved with its revision, stored, the rest untouched. */
export async function tryGroup(app, { name, settings: change }, kept) {
  await keepGroup(app, name, kept);
  const { settings: base, revision } = await app.rpc("OSConfigurationRpc.getSettings", { name, withRevision: true });
  const wanted = { ...base };
  for (const [key, value] of Object.entries(change)) wanted[key] = differing(base[key], value);
  assert.ok(Object.keys(change).some((key) => !same(base[key], wanted[key])), "It has these values already; there is nothing to try");
  const saved = await app.rpc("OSConfigurationRpc.saveSettings", { name, settings: wanted, expectedRevision: revision, base });
  assert.equal(saved.ok, true);
  const after = await read(app, name);
  for (const key of Object.keys(wanted)) assert.deepEqual(after[key], wanted[key], `${name}.${key}`);
}
