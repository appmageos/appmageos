// Single-file vendor drop-ins taken unchanged from an upstream release tarball, pinned by digest until
// the reproducible vendor build fetches and verifies them itself.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";

// DOMPurify sanitises every OS surface's HTML (src/client/core/Security.js), loaded by src/client/index.html.
// dist/purify.min.js of https://registry.npmjs.org/dompurify/-/dompurify-3.5.1.tgz
// (integrity sha512-9fRTM0QJhaSDzR2y4Ym59AW3J3wvNIsQrFQmDilCsExEA/Daks2t5UXh75tE38PB7v8S2/3+JP1UT89Zo9YvEg==),
// replacing 3.2.7, which predates several advisories fixed below 3.5.0.
const DROP_INS = [
  { file: "purify.min.js", version: "3.5.1", banner: /@license DOMPurify 3\.5\.1 /, sha256: "a13be6d8a4a810f42894a3112b219d642e403146100afee22d923a0ae9476d64" },
];

for (const { file, version, banner, sha256 } of DROP_INS) {
  test(`vendor/${file} is the unchanged upstream ${version} release`, async () => {
    const bytes = await readFile(new URL(`../src/client/vendor/${file}`, import.meta.url));
    assert.match(bytes.subarray(0, 200).toString("utf8"), banner);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), sha256);
  });
}
