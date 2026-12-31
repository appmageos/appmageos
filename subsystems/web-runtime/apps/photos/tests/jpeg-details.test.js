// Spec: docs/usage.md "Formats": an edited JPEG keeps the camera's date and place.
import test from "node:test";
import assert from "node:assert/strict";
import { photosApp, pictureFile, plain } from "./helpers/photos-screen.js";
import { withCameraDetails } from "../src/client/JpegDetails.js";

const A = "/home/u/Pictures/a.jpg";
const PREVIEW = "OLD-PREVIEW-PIXELS";
/** A JPEG with an Exif block: turn 6, the date, and a preview picture. */
function cameraPhoto({ little = true } = {}) {
  const jpeg = Buffer.from(pictureFile(8, 6, plain(200, 0, 0, 255), "image/jpeg"));
  const t = Buffer.alloc(200), u16 = (v, at) => (little ? t.writeUInt16LE(v, at) : t.writeUInt16BE(v, at)), u32 = (v, at) => (little ? t.writeUInt32LE(v, at) : t.writeUInt32BE(v, at));
  t.write(little ? "II" : "MM", 0); u16(42, 2); u32(8, 4);
  const entry = (at, tag, type, count, value) => { u16(tag, at); u16(type, at + 2); u32(count, at + 4); if (type === 3) u16(value, at + 8); else u32(value, at + 8); };
  u16(2, 8); entry(10, 0x0112, 3, 1, 6); entry(22, 0x0132, 2, 20, 100); u32(40, 34);
  u16(2, 40); entry(42, 0x0201, 4, 1, 130); entry(54, 0x0202, 4, 1, PREVIEW.length); u32(0, 66);
  t.write("2026:07:04 10:11:12\0", 100); t.write(PREVIEW, 130);
  const head = Buffer.from([0xff, 0xe1, 0, 0, 0x45, 0x78, 0x69, 0x66, 0, 0]); head.writeUInt16BE(t.length + 8, 2);
  return Buffer.concat([jpeg.subarray(0, 2), head, t, jpeg.subarray(2)]);
}
const text = (bytes) => Buffer.from(bytes).toString("latin1");

test("an edited JPEG keeps its date, stands upright and carries no preview of the old picture", { timeout: 60_000 }, async () => {
  for (const little of [true, false]) {
    const photo = cameraPhoto({ little });
    const screen = await photosApp({ files: { [A]: photo }, open: A });
    await screen.run("photos.transform", { kind: "flipX" });
    await screen.run("photos.save", { replace: true, document: screen.doc() });
    const saved = screen.disk.get(A);
    assert.match(text(saved), /2026:07:04 10:11:12/u);
    assert.doesNotMatch(text(saved), /OLD-PREVIEW/u);
    assert.equal(little ? saved.readUInt16LE(2 + 10 + 18) : saved.readUInt16BE(2 + 10 + 18), 1);
    const [r] = screen.pixel(A, 4, 3);
    assert.ok(Math.abs(r - 200) < 12, "still a picture for other programs");
    screen.close();
  }
});

test("a damaged or missing block never damages the new photo", { timeout: 60_000 }, () => {
  const fresh = pictureFile(4, 4, plain(1, 2, 3, 255), "image/jpeg"), photo = cameraPhoto();
  assert.equal(withCameraDetails(fresh, fresh), fresh);
  const broken = Buffer.from(photo); broken.writeUInt32LE(0xfffffff0, 2 + 10 + 4);
  assert.equal(withCameraDetails(fresh, broken), fresh);
  assert.equal(withCameraDetails(fresh, photo.subarray(0, 30)), fresh);
});
