// Built-in app guidelines, "Text direction": which texts keep their own order. The order on screen is measured in
// WebKit: tests/browser/text-direction/run.sh.
import test from "node:test";
import assert from "node:assert/strict";
import { directionOf, isRightToLeftLanguage, isolated, needsLeftToRight } from "../src/client/core/TextDirection.js";
import { TranslationManager } from "../src/client/core/TranslationManager.js";
import { serverText } from "../src/server/desktop/serverText.js";

test("a text that a right-to-left line would put in another order", () => {
  for (const text of ["- milk", "Friday.", "/home/user", "+1 202 555 0123", "5 files", "report (1)", "-5", "(12)", "~/Documents", "a@b.example,"]) assert.equal(needsLeftToRight(text), true, text);
  for (const text of ["", "milk", "report 5", "12", "192.168.1.1x", "مرحبا.", "- مرحبا milk", "10 - 5", "10:00 – 11:00", "…", "•"]) assert.equal(needsLeftToRight(text), text === "192.168.1.1x", text);
});

test("the direction of a line is that of its first letter; a number runs left to right; an empty line has none", () => {
  assert.deepEqual(["- milk", "- مرحبا milk", "+49 1", "", " - "].map(directionOf), ["ltr", "rtl", "ltr", null, null]);
  assert.deepEqual(["ar", "ar_EG.UTF-8", "en", "es", "arn", null].map(isRightToLeftLanguage), [true, true, false, false, false, false]);
});

test("only what needs it is wrapped, once, and only for a right-to-left language", () => {
  assert.equal(isolated("/home/user", true), "\u2066/home/user\u2069");
  assert.equal(isolated(isolated("/home/user", true), true), "\u2066/home/user\u2069");
  for (const value of ["report", 5, null, "مرحبا", "<b>5 files</b>"]) assert.equal(isolated(value, true), value);
  assert.equal(isolated("/home/user", false), "/home/user");
});

const manager = (language) => {
  const tx = new TranslationManager({ Logger: class { warn() {} info() {} }, events: { local: { on() {} } } });
  Object.assign(tx, { currentLanguage: language, availableLanguages: [{ code: "en", dir: "ltr" }, { code: "ar", dir: "rtl" }], translations: { "Saved to {path}": { en: "Saved to {path}", ar: "تم الحفظ في {path}" } } });
  return tx;
};

test("a path in an Arabic sentence keeps its order; other languages get the plain text", () => {
  assert.equal(manager("ar").t("Saved to {path}", { path: "/home/user" }), "تم الحفظ في \u2066/home/user\u2069");
  assert.equal(manager("en").t("Saved to {path}", { path: "/home/user" }), "Saved to /home/user");
});

test("a notification from the server does the same", async () => {
  const say = async (language) => (await serverText({ getService: async () => ({ getSettings: async () => ({ language }) }) }))("Check {name}", { name: "+1 202 555 0123" });
  assert.ok((await say("ar")).includes("\u2066+1 202 555 0123\u2069"));
  assert.equal(await say("en"), "Check +1 202 555 0123");
});
