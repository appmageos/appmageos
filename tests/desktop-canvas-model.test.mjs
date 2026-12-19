import assert from "node:assert/strict";
import test from "node:test";
import { DESKTOP_URI_MIME, PORTAL_TRANSFER_MIME, parseFileUriList, snapDesktopPoint } from "../subsystems/web-runtime/apps/system-ui-server/src/client/core/DesktopCanvasModel.js";

test("desktop drag contract uses standard MIME types", () => {
  assert.equal(DESKTOP_URI_MIME, "text/uri-list");
  assert.equal(PORTAL_TRANSFER_MIME, "application/vnd.portal.filetransfer");
});

test("URI lists ignore comments and decode file paths", () => {
  assert.deepEqual(parseFileUriList("# files\nfile:///home/appmage/My%20File.txt\r\nhttps://example.com"), ["/home/appmage/My File.txt"]);
});

test("desktop points clamp and snap to the grid", () => {
  assert.deepEqual(snapDesktopPoint(-4, 19), { x: 8, y: 16 });
});
