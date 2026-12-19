// os-cfg and the Assistant's os tool set a Box's sound, microphone and camera through the same
// spec as every other Box setting (one definition; the RPC schema already accepts them).
import test from "node:test";
import assert from "node:assert/strict";
import { MACHINES_CLI } from "../src/server/ai/commands/cli/machines.js";

const configure = MACHINES_CLI.commands["box configure"];

test("box configure turns sound, the microphone and the camera on or off", () => {
  for (const setting of ["sound", "microphone", "camera"]) {
    assert.ok(configure.options.some(option => option.flag === `--${setting} <mode>`), setting);
    for (const mode of ["on", "off"]) assert.deepEqual(configure.params({ name: "dev", [setting]: mode }), { name: "dev", [setting]: mode });
  }
  assert.throws(() => configure.params({ name: "dev", camera: "on", microphone: "on" }), /Choose one Box setting/);
});
