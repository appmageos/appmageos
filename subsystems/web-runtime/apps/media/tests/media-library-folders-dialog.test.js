// The command that opens Media › Library Folders shows that dialog, and can tell whether it is there.
import test from "node:test";
import assert from "node:assert/strict";
import { MediaWorkspaceController } from "../src/client/MediaWorkspaceController.js";
import { MediaWorkspaceState } from "../src/client/MediaWorkspaceState.js";
import { readFile } from "node:fs/promises";

test("workspace.library.folders.open shows the dialog with the library's folders", async () => {
  const app = await readFile(new URL("../src/client/components/OsMediaApp.js", import.meta.url), "utf8");
  const [, read, run] = /id: "workspace\.library\.folders\.open"[\s\S]*?verify: (\(\) => [^\n]+)\n\s*\}, (\(\) => [^\n]+)\);/u.exec(app);
  const window = { workspaceState: new MediaWorkspaceState() };
  window.workspace = Object.assign(Object.create(MediaWorkspaceController.prototype), { state: window.workspaceState });
  const bound = (source) => new Function(`return ${source};`).call(window);
  assert.equal(bound(read)(), false);
  bound(run)();
  assert.equal(window.workspaceState.activeModal, "library_folders");
  assert.equal(bound(read)(), true);
});
