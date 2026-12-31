// The installer says "this USB drive" only when AppMageOS runs from one (storage.systemDrive).
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { driveText, drivePairs, setSystemDrive } from "../src/client/components/driveText.js";
import { optionText } from "../src/client/components/InstallOptions.js";
import { installerErrorSentence, portableErrorMessage, INSTALLER_ERROR_CODES } from "../src/client/components/installerErrors.js";

const components = new URL("../src/client/components/", import.meta.url);
const dictionaries = new URL("../../system-ui-server/src/client/i18n/", import.meta.url);

// These name another USB drive, not the one AppMageOS runs from: a stick to start the installer from, or one
// to copy files to.
const OTHER_DRIVE = ["INSTALLED_SYSTEM", "INSTALLER_RUNNING_FROM_TARGET", "CARRY_TOO_LARGE"];

test("on a virtual disk or a card no sentence of the way to keep AppMageOS says USB", () => {
  const option = { id: "portable", kind: "portable", available: true };
  try {
    for (const kind of ["virtual", "card", "internal"]) {
      setSystemDrive(kind);
      assert.equal(optionText(option, { systemDrive: kind }).title, "Keep using this drive");
      for (const code of INSTALLER_ERROR_CODES.filter((one) => !OTHER_DRIVE.includes(one))) {
        assert.doesNotMatch(portableErrorMessage({ code }), /USB|stick/u, code);
        assert.doesNotMatch(installerErrorSentence(code), /USB|stick/u, code);
      }
    }
    for (const kind of ["usb", "unknown", undefined]) {
      setSystemDrive(kind);
      assert.equal(optionText(option, { systemDrive: kind }).title, "Keep using this USB drive");
    }
  } finally { setSystemDrive("usb"); }
});

test("each pair replaces a sentence the installer really shows, and is translated", async () => {
  const files = (await readdir(components)).filter((name) => name.endsWith(".js") && name !== "driveText.js");
  const source = (await Promise.all(files.map((name) => readFile(new URL(name, components), "utf8")))).join("\n");
  const words = Object.fromEntries(await Promise.all(["en", "es", "hi", "ta", "ar"].map(async (language) =>
    [language, JSON.parse(await readFile(new URL(`${language}.json`, dictionaries), "utf8"))])));
  for (const [usb, plain] of drivePairs()) {
    assert.ok(source.includes(JSON.stringify(usb)), `not shown any more: ${usb}`);
    assert.doesNotMatch(plain, /USB|stick/u);
    for (const [language, dictionary] of Object.entries(words)) {
      assert.ok(dictionary[plain], `${language}: ${plain}`);
      assert.doesNotMatch(dictionary[plain], /USB/u, language);
    }
  }
  assert.equal(driveText("Install AppMageOS"), "Install AppMageOS");
});
