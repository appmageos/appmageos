// Panels that are always there never load a picture from another computer, and a request whose sentence leaves
// something out is approved only where all of it is shown.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { ownPicture } from "../src/client/core/Security.js";
import { showsAll } from "../src/server/ai/tools/ActionDescription.js";
import { AgentToolRegistry } from "../src/server/ai/tools/AgentToolRegistry.js";

const log = { info() {}, warn() {}, error() {}, debug() {} };

test("a picture of this origin or inside the text is shown; one from elsewhere is not", () => {
  for (const own of ["/api/files/stream?path=%2Fhome%2Fa%2Fcover.jpg", "data:image/png;base64,iVBORw0KGgo="]) assert.equal(ownPicture(own), own);
  for (const other of ["https://radio.example/logo.png", "http://radio.example/x", "//radio.example/x", "/\\radio.example/x", "file:///home/a/x.png", "data:image/svg+xml;base64,PHN2Zz4=", "javascript:1", "", null]) {
    assert.equal(ownPicture(other), "", String(other));
  }
});

test("quick settings shows a track's artwork only when it is ours", async () => {
  const source = await readFile(new URL("../../desktop-shell/src/client/components/overlays/OsQuickSettings.js", import.meta.url), "utf8");
  const pictures = [...source.matchAll(/<img src="\$\{([^}]*)\}"/gu)].map((match) => match[1]);
  assert.equal(pictures.length, 2);
  for (const picture of pictures) assert.match(picture, /ownPicture\(/u);
});

test("a tool that writes or runs something says all its text in the sentence, or is approved in the full card", () => {
  const registry = new AgentToolRegistry({}, log);
  const tools = Object.fromEntries(registry.getToolDefinitions().map(({ function: { name, parameters } }) => [name, parameters]));
  // run_privileged is always approved in the window, with the password; the choice of a keyring is not what is typed.
  const given = { write_file: {}, edit_file: {}, delete_file: {}, run_shell_command: {}, secret_type: { keyring: null } };
  for (const [name, fixed] of Object.entries(given)) {
    const texts = Object.entries(tools[name].properties).filter(([key, schema]) => schema.type === "string" && !schema.enum && key !== "approval" && !(key in fixed)).map(([key]) => key);
    assert.ok(texts.length, name);
    const sentence = registry.describeAction(name, Object.fromEntries(texts.map((key) => [key, `mark-${key}`])));
    const missing = texts.filter((key) => !sentence.includes(`mark-${key}`));
    assert.ok(!missing.length || !showsAll(name, sentence), `${name} leaves out ${missing.join(", ")}`);
  }
});
