// What only a person may read on a page (data-secret: a recovery code) leaves it through no reading step of the UI controller.
import test from "node:test";
import assert from "node:assert/strict";
import { attributesOf, textOf } from "../src/client/core/UiController.js";

test("a secret on the page is read as ***, alone and inside what holds it", () => {
  const code = { textContent: "AAAA-BBBB", closest: () => code, querySelector: () => null };
  assert.equal(textOf(code), "***");
  const card = { closest: () => null, querySelector: () => code, get textContent() { return `Your code: ${code.textContent}`; },
    cloneNode() { const copy = { textContent: code.textContent, attributes: [], removeAttribute() {} }; return { querySelectorAll: () => [copy], get textContent() { return `Your code: ${copy.textContent}`; } }; } };
  assert.equal(textOf(card), "Your code: ***");
  assert.equal(code.textContent, "AAAA-BBBB", "the page itself keeps it");
  assert.equal(textOf({ closest: () => null, querySelector: () => null, textContent: "Hello" }), "Hello");
});

test("attributes that may repeat a secret (title, aria-label, data-…) are masked, also on a copy of the page around it", () => {
  const attributes = [["id", "code"], ["class", "big"], ["data-secret", ""], ["title", "1234-5678"], ["aria-label", "Code 1234-5678"], ["data-code", "1234-5678"], ["value", "1234-5678"]].map(([name, value]) => ({ name, value }));
  const inside = { attributes, closest: () => inside };
  assert.deepEqual(attributesOf(inside), { id: "code", class: "big", "data-secret": "", title: "***", "aria-label": "***", "data-code": "***", value: "***" });
  assert.deepEqual(attributesOf({ attributes, closest: () => null }).title, "1234-5678", "elsewhere nothing changes");
  const copied = { attributes: [...attributes], textContent: "1234-5678", removeAttribute(name) { this.attributes = this.attributes.filter((one) => one.name !== name); } };
  const around = { closest: () => null, querySelector: () => inside, cloneNode: () => ({ querySelectorAll: () => [copied], get textContent() { return copied.textContent; } }) };
  assert.equal(textOf(around), "***");
  assert.deepEqual(copied.attributes.map(({ name }) => name), ["id", "class", "data-secret"]);
});
