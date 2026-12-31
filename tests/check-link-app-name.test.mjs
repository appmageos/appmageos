// The gate behind the name "AppMage Link": what people read has the one spelling, internal names stay.
import test from "node:test";
import assert from "node:assert/strict";
import { codeTexts, dictionaryFaults, faultsIn, wrongNames } from "../scripts/check-link-app-name.mjs";

test("every other spelling is found", () => {
  for (const text of ["Open MageLink", "Open magelink now", "Mage Link", "mage-link", "AppMageLink", "AppMage-Link", "AppMage link", "MageLink's Devices page", "App Mage Link"]) {
    assert.equal(wrongNames(text).length, 1, text);
  }
});

test("the right name, a case ending, an address, an internal name and other words pass", () => {
  for (const text of ["Open AppMage Link on your phone", "AppMage Link-ஐ திறக்கவும்", "AppMage Link's Devices page", "guide:user/magelink/removing-a-machine", "[phone](magelink/use-your-phone.md)", "org.appmage.MageLink", "magelink", "Broken image link", "Image Links"]) {
    assert.deepEqual(wrongNames(text), [], text);
  }
});

test("a translation has to keep the name", () => {
  assert.deepEqual(dictionaryFaults({ "Open AppMage Link": "Abre AppMage Link" }), []);
  assert.equal(dictionaryFaults({ "Open AppMage Link": "Abre el enlace" }).length, 1);
  assert.equal(dictionaryFaults({ "Open AppMage Link": "Abre AppMage Link o MageLink" }).length, 1);
});

test("texts and templates in the code count, comments do not", () => {
  const code = "// MageLink calls this\nconst a = t(\"Open MageLink\");\nconst b = `<p>${a} in MageLink</p>`;\n/* MageLink */ const c = 1;";
  assert.deepEqual(codeTexts(code).filter((one) => /MageLink/u.test(one.text)).map((one) => one.line), [2, 3]);
  assert.equal(faultsIn("subsystems/web-runtime/apps/x/src/client/x.js", code).length, 2);
});

test("a published release note keeps the name it had", () => {
  assert.deepEqual(faultsIn("project/docs/user/release-notes.md", "**MageLink** on the web"), []);
});
