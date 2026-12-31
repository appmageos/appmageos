// The private-names check: third-party project and client names never go into the repo.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseNames, hitsIn } from "../check-private-names.mjs";

test("the list skips blanks and comments; hits are case-insensitive, by line", () => {
  const names = parseNames("# comment\n\nAcmeCorp\n  Widget Works \n");
  assert.deepEqual(names, ["AcmeCorp", "Widget Works"]);
  assert.deepEqual(hitsIn("fix: one\nport from acmecorp's tool\nok\nlike WIDGET WORKS does", names), [{ line: 2, name: "AcmeCorp" }, { line: 4, name: "Widget Works" }]);
  assert.deepEqual(hitsIn("docs: tighten design notes", names), []);
});

// TASK-793: no phone numbers in the repo. Real numbers below are made up for the shapes only and
// built at run time, so this file itself stays clean.
import { ALLOWED, phonesIn, isFictionalPhone, valueNeedles } from "../check-private-names.mjs";
const real = (...parts) => parts.join("");

test("phone-number shapes are caught as people and code write them", () => {
  for (const line of [
    `call ${real("+91", "98111", "22334")} now`,
    `dial ${real("+1 30", "3 46", "1 7722")}`,
    `"Caller" <sip:${real("+9198", "11122334")}@sip.example.test>`,
    `mobile ${real("98", "111 22", "334")}`,
    `caller = "${real("98", "11122334")}"`,
    `sip:${real("1303", "4617722")}@pbx.example.test`,
    `where id like '%${real("9198", "11122334")}%'`,
    `office (${real("303) 46", "1-7722")}`,
  ]) assert.ok(phonesIn(line).length >= 1, line);
});

test("fictional ranges, placeholders and numbers that are not phone numbers pass", () => {
  for (const line of [
    "+1 202 555 0147", "+15550100", "(555) 000-0000", "+12125551234", "+44 20 7946 0991", "+44 7700 900123",
    "+91 98765 43210", "+1234567890", "+10000000000", "+44 20 0000 0000",
    "size 6442450944 bytes", 'mark "1796946000"', '"315582913888-abc.apps.example"', "x)+0.346479)-0.0285998",
    "Bay_%2819331577493%29.jpg", "v1.2.3456789012", "#4155552671",
  ]) assert.deepEqual(phonesIn(line), [], line);
  assert.equal(isFictionalPhone("12025550147"), true);
  assert.equal(isFictionalPhone(real("1303", "4617722")), false);
});

test("an exception holds for its exact text in its exact file only", () => {
  for (const { file, value, reason } of ALLOWED) {
    assert.ok(reason.length > 10, file);
    assert.deepEqual(phonesIn(`a)${value}*b`, file), []);
    assert.deepEqual(phonesIn(`a)${value}*b`, "subsystems/other.js"), [value]);
    assert.deepEqual(phonesIn(`a)${value}*b`), [value]);
    assert.equal(phonesIn(`call ${real("+91", "98111", "22334")}`, file).length, 1);
  }
});

test("a private value is searched as written and as its digits", () => {
  const v = real("+1 303 ", "461 7722");
  assert.deepEqual(valueNeedles({ a: v, b: "x" }).sort(), [v, real("1303", "4617722"), real("303", "4617722")].sort());
});
