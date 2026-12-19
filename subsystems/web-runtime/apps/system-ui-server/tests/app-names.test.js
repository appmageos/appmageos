import test from "node:test";
import assert from "node:assert/strict";
import { appByName } from "../src/server/desktop/AppNames.js";

const apps = [
  { id: "org.appmage.Settings", name: "Settings" },
  { id: "org.appmage.TextEditor", name: "Text Editor" },
  { id: "org.appmage.Files", name: "Files" },
  { id: "org.appmage.FileSync", name: "File Sync" }
];

test("apps are found by id, name or the id's last part, as people say them", () => {
  assert.equal(appByName(apps, "org.appmage.Files").id, "org.appmage.Files");
  assert.equal(appByName(apps, "settings").id, "org.appmage.Settings");
  assert.equal(appByName(apps, "text editor").id, "org.appmage.TextEditor");
  assert.equal(appByName(apps, "TextEditor").id, "org.appmage.TextEditor");
  assert.equal(appByName(apps, "files").id, "org.appmage.Files");
  assert.equal(appByName(apps, "sett").id, "org.appmage.Settings");
});

test("an unknown or ambiguous name finds nothing rather than guessing", () => {
  assert.equal(appByName(apps, "spreadsheet"), null);
  assert.equal(appByName(apps, "file"), null);
  assert.equal(appByName(apps, ""), null);
});

test("a trailing generic word still names the app (media-player, wallet app)", () => {
  const apps = [{ id: "org.appmage.Media", name: "Media" }, { id: "org.appmage.Wallet", name: "Wallet" }, { id: "org.appmage.Calculator", name: "Calculator" }];
  assert.equal(appByName(apps, "media-player")?.id, "org.appmage.Media");
  assert.equal(appByName(apps, "wallet app")?.id, "org.appmage.Wallet");
  assert.equal(appByName(apps, "nothing-player"), null);
});

test("launchApp with only a web address opens it in the default browser", async () => {
  const src = await import("node:fs/promises").then((fs) => fs.readFile(new URL("../src/server/rpc/DesktopAppRegistryRpc.js", import.meta.url), "utf8"));
  assert.match(src, /if \(!targetId && url\) return this\.openUrl\(\{ url \}, context\)/u);
});
