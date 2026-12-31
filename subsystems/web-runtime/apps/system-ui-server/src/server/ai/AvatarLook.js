// The look of the desktop avatar, as the Assistant may change it when the person asks: these names and nothing else.
// The rest of the Assistant's settings (its instructions, memory, tools, wake word, what it may do) only the person
// changes, in Settings: they decide how it works, and text it reads could ask for them.
import { AVATAR_MODELS, AVATAR_PATTERNS, AVATAR_SIZES, AVATAR_THEMES, AVATAR_VOICES } from "../../client/core/avatar/AvatarThemeCatalog.js";

/** What a caller says: where the avatar's settings keep it. */
export const AVATAR_LOOK = Object.freeze({
  shown: "enabled", character: "modelId", size: "sizeId", colours: "themeId", pattern: "patternId", voice: "voice",
  wanders: "wanderEnabled", sounds: "soundEnabled", bubble: "bubbleEnabled", actsOutWork: "assistantAnimates",
});
const named = (list) => list.map((one) => ({ id: one.id, name: one.displayName || one.name }));
export const AVATAR_CHOICES = Object.freeze({
  character: named(AVATAR_MODELS), size: named(AVATAR_SIZES), colours: named(AVATAR_THEMES), pattern: named(AVATAR_PATTERNS),
  voice: AVATAR_VOICES.map((id) => ({ id, name: id })),
});

/** The look now, from the Assistant's settings. */
export const lookOf = (settings) => Object.fromEntries(Object.entries(AVATAR_LOOK).map(([name, key]) => [name, settings?.avatar?.[key] ?? null]));

/** The part of the settings a change of the look writes: `{ avatar }` and never anything beside it. */
export function lookPatch(change) {
  const names = Object.keys(change || {}), other = names.filter((name) => !Object.hasOwn(AVATAR_LOOK, name));
  const refuse = (text) => { throw Object.assign(new Error(text), { code: "INVALID_COMMAND_INPUT" }); };
  if (other.length) refuse(`Not a part of the avatar's look: ${other.join(", ")}. Parts: ${Object.keys(AVATAR_LOOK).join(", ")}.`);
  if (!names.length) refuse(`Say what to change: ${Object.keys(AVATAR_LOOK).join(", ")}.`);
  for (const name of names) {
    const choices = AVATAR_CHOICES[name];
    if (choices ? !choices.some((one) => one.id === change[name]) : typeof change[name] !== "boolean") {
      refuse(choices ? `No ${name} of that name. Choices: ${choices.map((one) => one.id).join(", ")}.` : `${name} is true or false.`);
    }
  }
  return { avatar: Object.fromEntries(names.map((name) => [AVATAR_LOOK[name], change[name]])) };
}
