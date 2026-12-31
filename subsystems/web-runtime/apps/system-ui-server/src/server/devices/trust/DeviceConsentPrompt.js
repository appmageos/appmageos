// The questions about a MageLink device (desktop/PersonQuestion.js: who can answer them, and what counts as an
// answer; rules: specs/device-permissions.md):
//   pair          a device that is new here, once, for everything: a switch for each use, and "Remember"
//   use           one use of a paired device that is set to Ask
//   unrecognised  a remote desktop whose viewer brings no device this computer can recognise, for this time only
import { askPersonWithSwitches } from "../../desktop/PersonQuestion.js";

const PLATFORM_NAMES = { android: "Android", ios: "iPhone or iPad", windows: "Windows", macos: "Mac", linux: "Linux", web: "web browser", appmageos: "AppMageOS" };
const USE_NAMES = { desktop: "Screen and control", assistant: "Assistant" };
const USE_QUESTIONS = {
  desktop: ["Let {device} open a remote desktop of this computer?", "It can then see every screen of this computer and use the keyboard and mouse. You can change what it may do in Settings, Paired devices."],
  assistant: ["Let {device} use the Assistant of this computer?", "It can then chat with the Assistant here as you. You can change what it may do in Settings, Paired devices."],
};
const MACHINE_QUESTION = ["Let {device} use the virtual machine {machine}?", "It can then see its screen, start and stop it. You can change what it may do in Settings, Paired devices."];
const REMEMBER = "remember";

const questions = {
  pair: ({ deviceName, ownerEmail, platform, keyStrength, uses = [] }) => (t) => ({
    title: t("Pair this device?"),
    message: [
      t("{device} of {person} wants to use this computer.", { device: deviceName, person: ownerEmail || t("someone in your account") }),
      t("This {platform} device signed in to AppMage Link with that AppMage Account. Choose what it may do here. Screen and control includes your virtual machines and the device's camera as a webcam. If this computer remembers it, you aren't asked again.", { platform: t(PLATFORM_NAMES[platform] || "AppMage Link") }),
      ["software", "web"].includes(String(keyStrength)) ? t("Its key is kept in software, not in secure hardware.") : "",
      t("You can change this or forget the device in Settings, Paired devices."),
    ].filter(Boolean).join(" "),
    switches: [...uses.map((use) => ({ id: use, label: t(USE_NAMES[use]), on: true })), { id: REMEMBER, label: t("Remember for this device"), on: true }],
  }),
  use: ({ deviceName, use, machine = null, remember }) => (t) => ({
    title: t((machine ? MACHINE_QUESTION : USE_QUESTIONS[use])[0], { device: deviceName, machine }),
    message: t((machine ? MACHINE_QUESTION : USE_QUESTIONS[use])[1]),
    switches: [{ id: REMEMBER, label: t("Remember for this device"), on: remember === true }],
  }),
  unrecognised: ({ machine = null }) => (t) => (machine ? {
    title: t("Allow a device to use the virtual machine {machine}?", { machine }),
    message: t("Someone signed in to your AppMage Account wants to see its screen, start it or stop it. This computer can't recognise the device, so it can't be paired. Allowed, it counts for this time only."),
  } : {
    title: t("Allow this remote desktop?"),
    message: [
      t("Someone signed in to your AppMage Account wants to see every screen of this computer and use the keyboard and mouse. This computer can't recognise the device, so it can't be paired."),
      t("Allowed, it stays open until that device disconnects."),
    ].join(" "),
  }),
};

/** @returns {(req: {kind: "pair"|"use"|"unrecognised", ...}, options?: {signal?: AbortSignal}) => Promise<{answer: "allow"|"deny", uses?: object, remember?: boolean}>} */
export function createDeviceConsentPrompter(appServer) {
  return async ({ kind = "pair", ...about }, { signal } = {}) => {
    const { answer, switches } = await askPersonWithSwitches(appServer, questions[kind](about), { signal });
    if (answer !== "allow") return { answer };
    const { [REMEMBER]: remember, ...uses } = switches;
    return { answer, ...(remember === undefined ? {} : { remember }), ...(kind === "pair" ? { uses } : {}) };
  };
}
