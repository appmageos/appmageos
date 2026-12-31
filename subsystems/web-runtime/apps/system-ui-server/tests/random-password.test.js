// New passwords (Wallet's dialog, `secrets generate`) come from the system's random source.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PASSWORD_LENGTHS, randomPassword } from "../src/client/core/RandomPassword.js";

test("a new password has the asked length and every kind of character, and none that look alike", () => {
  const made = new Set();
  for (const length of PASSWORD_LENGTHS) for (const symbols of [true, false]) for (let at = 0; at < 200; at += 1) {
    const password = randomPassword(length, symbols);
    assert.equal(password.length, length);
    assert.match(password, symbols ? /^[A-HJ-NP-Za-km-z2-9\-_.:!@#%+=]+$/u : /^[A-HJ-NP-Za-km-z2-9]+$/u);
    for (const kind of [/[A-Z]/u, /[a-z]/u, /[0-9]/u]) assert.match(password, kind);
    assert.equal(/[^A-Za-z0-9]/u.test(password), symbols);
    made.add(password);
  }
  assert.equal(made.size, PASSWORD_LENGTHS.length * 400);
});

test("bytes that would favour some characters are thrown away", t => {
  const real = globalThis.crypto.getRandomValues.bind(globalThis.crypto);
  let first = true;
  t.mock.method(globalThis.crypto, "getRandomValues", bytes => { if (!first) return real(bytes); first = false; return bytes.fill(255); });
  const password = randomPassword(20, true);
  assert.equal(first, false);
  assert.ok(new Set(password).size > 5, "255 is above the last whole round of the alphabet");
});

test("there is one maker, and it doesn't use Math.random", async () => {
  const maker = await readFile(new URL("../src/client/core/RandomPassword.js", import.meta.url), "utf8");
  assert.doesNotMatch(maker, /Math\.random/u);
  for (const user of ["../src/server/ai/secrets/AgentSecrets.js", "../../wallet/src/client/components/OsWalletApp.js"]) {
    const source = await readFile(new URL(user, import.meta.url), "utf8");
    assert.match(source, /import \{[^}]*randomPassword[^}]*\}/u, user);
    assert.doesNotMatch(source, /function randomPassword/u, user);
  }
});
