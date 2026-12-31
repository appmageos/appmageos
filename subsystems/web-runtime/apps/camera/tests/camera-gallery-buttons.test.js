// The buttons under a photo or video in the gallery do what they say, and say so when it did not work.
import test from "node:test";
import assert from "node:assert/strict";
import { cameraComponent } from "./helpers/camera-component-fixture.js";

const FILE = "~/Pictures/Camera/one.jpg";

function gallery({ fails = false } = {}) {
  const done = [], said = [];
  const act = (name, result) => async (filePath) => { if (fails) throw new Error("no"); done.push([name, filePath]); return { filePath, ...result }; };
  const model = {
    recent: [{ kind: "photo", filePath: FILE }], settings: {}, snapshot: () => ({}), subscribe: () => () => {}, dispose() {}, destroy() {},
    host: { rpc: async () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); } },
    openCapture: act("open", { opened: true }), copyCapture: act("copy", { copied: true }), showInFiles: act("folder", { shown: true }), trashCapture: act("trash", { trashed: true }),
    announce: (code) => said.push(code),
  };
  const app = Object.assign(cameraComponent(model), { t: (words) => words });
  const press = (action) => app.onGalleryClick({ target: { closest: () => ({ dataset: { action }, closest: () => ({ dataset: { index: "0" } }) }) } });
  return { done, said, press };
}

for (const action of ["open", "copy", "folder", "trash"]) {
  test(`the gallery's "${action}" button runs its command for that file`, async () => {
    const { done, said, press } = gallery();
    await press(action);
    assert.deepEqual([done, said], [[[action, FILE]], []]);
  });
}

test("a button that did not work says so", async () => {
  const { said, press } = gallery({ fails: true });
  await press("copy");
  assert.deepEqual(said, ["CAPTURE_ACTION_FAILED"]);
});
