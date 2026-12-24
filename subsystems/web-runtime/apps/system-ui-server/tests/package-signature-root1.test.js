// Root1 checks a package's signature over the same bytes as the session (creations/AppImage.js
// canonical and appmage_dbus_server/signed_artifacts.py canonical): a description signed by one is
// verified by the other, whatever its text and numbers are.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { canonical, keyIdOf, signBody } from "../src/server/creations/AppImage.js";

const root1 = fileURLToPath(new URL("../../../../../mkosi.extra/usr/lib/appmage", import.meta.url));

function python(code, input) {
  const result = spawnSync("python3", ["-c", `import json, sys\nsys.path.insert(0, ${JSON.stringify(root1)})\nfrom appmage_dbus_server import signed_artifacts as s\n${code}`],
    { input, encoding: "utf8", timeout: 60000 });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

const body = {
  format: 1, id: "local.me.Water", kind: "app", name: "Wässer \u2028 \u0007 \"q\" \\ / 水 \ud83d\ude00",
  manifest: { b: true, a: null, "\ud83d\ude00": 1, "\uffee": 2, B: [], é: {},
    numbers: [0, -0, 1, -1.5, 0.1, 1e21, 1e20, 123456789012345680000, 1e-6, 1e-7, 1.5e-9, 5e-324, 1.7976931348623157e308, 0.30000000000000004, 9007199254740993] },
};

test("both write the same bytes for the same description", () => {
  assert.equal(python("sys.stdout.buffer.write(s.canonical(json.load(sys.stdin)).encode())", JSON.stringify(body)), canonical(body));
});

test("Root1 accepts the session's signature and refuses a changed description", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const key = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
  const signed = { ...body, publisher: { key, keyId: keyIdOf(key), name: "Asha" } };
  const envelope = { body: signed, signature: signBody(signed, privateKey) };
  const check = value => python(`try:\n  print(s.verify_package(sys.stdin.read(), id="local.me.Water")["id"])\nexcept s.SignedArtifactError as e:\n  print("refused:", e)`, JSON.stringify(value)).trim();
  assert.equal(check(envelope), "local.me.Water");
  assert.match(check({ ...envelope, body: { ...signed, name: "Other" } }), /^refused: the package signature is not valid/u);
  assert.match(check({ body: { ...body, publisher: null }, signature: null }), /^refused:/u);
});
