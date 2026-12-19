import test from "node:test";
import assert from "node:assert/strict";
import { parseOsRelease } from "../src/server/helpers/os-release.js";

test("the version is the release, the build is separate (BUILD_ID used to win)", () => {
  const out = parseOsRelease('PRETTY_NAME="AppMageOS"\nNAME="AppMageOS"\nVERSION_ID=0.2.0\nIMAGE_VERSION="0.2.0"\nBUILD_ID=20261201.6e3d3e62\n');
  assert.deepEqual(out, { osName: "AppMageOS", prettyName: "AppMageOS", osVersion: "0.2.0", osBuild: "20261201.6e3d3e62" });
  assert.equal(parseOsRelease("").osVersion, "Rolling");
});
