// What ends by itself says who renews it (scripts/check-lifetimes.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { lengthsIn, problems } from "../check-lifetimes.mjs";

test("the repository's lengths and the list agree", () => {
  assert.match(execFileSync("node", [path.resolve(import.meta.dirname, "../check-lifetimes.mjs")], { encoding: "utf8" }), /^check-lifetimes: ok/u);
});

test("a new length is seen in JavaScript, Rust, Python and shell code", () => {
  for (const [line, name] of Object.entries({
    "const AGENT_TOKEN_TTL_SECONDS = 30 * 86400;": "AGENT_TOKEN_TTL_SECONDS", "export const TTL_MS = 5;": "TTL_MS", "  static LEASE_MS = 2000;": "LEASE_MS",
    "pub const ROTATE_AFTER_MS: i64 = 60;": "ROTATE_AFTER_MS", "pub(crate) const KEY_LIFETIME: Duration = Duration::from_secs(9);": "KEY_LIFETIME",
    "TOKEN_TTL = 30": "TOKEN_TTL", "const APP_TOKEN_MAX_AGE: i32 = 15 * 60;": "APP_TOKEN_MAX_AGE", "const HELD_TICKET_MS = 5;": "HELD_TICKET_MS", '    end = days("APPMAGE_KEY_VALID_DAYS", 90)': "APPMAGE_KEY_VALID_DAYS",
    "jwt.sign(claims, key, { expiresIn: '30d' });": "expiresIn", "openssl req -x509 -days 30 -out a.pem": "certificate",
  })) assert.deepEqual(lengthsIn(line), [name], line);
});

test("a word that only contains one of the names, a use and a comment are no length", () => {
  for (const line of ["const SETTLE_MS = 5;", "const RELEASE_NAME = 'x';", "if (TTL_MS === 5) go();", "wait(TTL_MS);", "// const TTL_MS = 5;", "# TOKEN_TTL = 5", "return { expiresIn: seconds };"]) assert.deepEqual(lengthsIn(line), [], line);
});

test("a length without an entry, an entry with a gap and an entry without its length fail", () => {
  const whole = { what: "a token", lasts: "1 day", renewal: "the computer" };
  assert.deepEqual(problems(["a.js TTL_MS"], { "a.js TTL_MS": whole }), []);
  assert.equal(problems(["a.js TTL_MS"], {}).length, 1);
  assert.equal(problems(["a.js TTL_MS"], { "a.js TTL_MS": { ...whole, renewal: " " } }).length, 1);
  assert.match(problems([], { "a.js TTL_MS": whole })[0], /not in the code/u);
});
