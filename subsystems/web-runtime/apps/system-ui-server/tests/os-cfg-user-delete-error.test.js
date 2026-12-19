// `os-cfg user delete` printed an empty error when appmage-userctl failed (its message ended
// in a newline after a traceback) and still exited 0. It now shows the helper's own last
// stderr line, never an empty one, and exits 1.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { removedDataText, userctlErrorText } from "../src/bin/userctl-error.js";

test("the error is the helper's own last line, never empty", () => {
  assert.equal(userctlErrorText({ stderr: "Traceback (most recent call last):\n  ...\nanna's home is still in use\n\n", status: 1 }),
    "anna's home is still in use");
  assert.equal(userctlErrorText({ stderr: "", status: 4, message: "Command failed: /usr/lib/appmage/appmage-userctl remove anna\n" }),
    "appmage-userctl exited with status 4");
  assert.equal(userctlErrorText({ message: "spawn EACCES\n" }), "spawn EACCES");
  assert.equal(userctlErrorText(undefined), "appmage-userctl failed");
});

test("user delete reports the helper's reason and exits 1", () => {
  const source = fs.readFileSync(new URL("../src/bin/os-cfg.js", import.meta.url), "utf8");
  const body = source.slice(source.indexOf("'user delete'"), source.indexOf("'user privilege'"));
  assert.match(body, /userctlErrorText\(err\)/);
  assert.match(body, /process\.exitCode = 1/);
  assert.ok(body.includes("runHomedUserctl('remove', username, { erase: options.erase === true }, { quiet: true })"),
    "the helper's stderr is printed once, by os-cfg, and only --erase asks for the data to go");
});

test("user delete says what happened to the data", () => {
  assert.match(removedDataText("kept"), /are kept/);
  assert.match(removedDataText("erased"), /are erased/);
  assert.match(removedDataText("erasing"), /still being erased/);
  assert.equal(removedDataText("none"), "");
});

test("the Assistant's os-cfg never erases, before anything else is looked at", () => {
  const cli = fileURLToPath(new URL("../src/bin/os-cfg.js", import.meta.url));
  const run = (actor, ...args) => spawnSync(process.execPath, [cli, "user", ...args], { encoding: "utf8", env: { ...process.env, APPMAGE_ACTOR: actor } });
  const target = `leftover-${"a".repeat(32)}`;
  for (const actor of ["assistant", "automation"]) {
    for (const args of [["erase-kept", target], ["delete", "appmage", "--erase"]]) {
      const { status, stderr } = run(actor, ...args);
      assert.equal(status, 1);
      assert.match(stderr, /needs a person/);
    }
  }
  assert.doesNotMatch(run("", "erase-kept", target).stderr, /needs a person/, "a person's own os-cfg goes on to the root check");
});
