// The model gate: a default or built-in model with a limit fails, a chosen one may have it, and no record is missing.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { EXCEPTIONS, problems } from "../check-model-rights.mjs";
import { checkRightsAddresses } from "../check-model-sources.mjs";
import { IMAGE_MODEL_RIGHTS, MODEL_RIGHTS, limitsOf } from "../../subsystems/web-runtime/apps/system-ui-server/src/server/ai/ModelRights.js";

const at = "https://example.org/x";
const free = { license: "MIT", source: at, limit: null, credits: [], data: { about: "Texts", source: at, published: true, researchOnly: null } };
const revenue = { ...free, limit: { kind: "revenue", source: at } };
const research = { ...free, data: { ...free.data, researchOnly: { name: "Study", source: at, allows: null } } };
const check = (record, over = {}) => problems({ catalog: [{ id: "m" }], rights: record ? { m: record } : {}, imageRights: {}, defaults: ["m"], exceptions: {}, ...over });

test("a default without a limit is fine, also when its data is not published in detail or its publisher allows models", () => {
  assert.deepEqual(check(free), []);
  assert.deepEqual(check({ ...free, data: { ...free.data, published: false } }), []);
  assert.deepEqual(check({ ...free, data: { ...free.data, researchOnly: { name: "Study", source: at, allows: at } } }), []);
});

test("a default with a limit fails; as a choice it is allowed", () => {
  for (const [record, says] of [[revenue, /licence limits commercial use/u], [research, /Study, which may only be used for research/u]]) {
    assert.match(check(record).join(), says);
    assert.deepEqual(check(record, { defaults: [] }), []);
  }
});

test("a missing record or address fails, also for a model that is only a choice", () => {
  for (const record of [null, { ...free, source: "" }, { ...free, data: { ...free.data, source: "a book" } }, { ...revenue, source: "" }]) {
    assert.equal(check(record, { defaults: [] }).length, 1);
  }
});

test("a model inside the image counts like a default, and every model file belongs to a record", () => {
  const files = ["mkosi.extra/usr/share/appmage/models/wake/a.onnx", "docs/a.onnx"];
  const imageRights = { wake: { ...free, path: "usr/share/appmage/models/wake" } };
  assert.deepEqual(check(free, { files, imageRights }), []);
  assert.match(check(free, { files }).join(), /models\/wake\/a\.onnx is in the image but not in/u);
  assert.match(check(free, { scripts: 'fetch.sh "$TREE/usr/share/appmage/models/new"' }).join(), /models\/new is in the image/u);
  assert.match(check(free, { imageRights: { wake: { ...research, path: "x" } } }).join(), /wake: it was trained on Study/u);
});

test("an exception is named, and goes when it is no longer needed", () => {
  assert.deepEqual(check(research, { exceptions: { m: "until it is replaced" } }), []);
  assert.match(check(free, { exceptions: { m: "until it is replaced" } }).join(), /no longer needs it/u);
  for (const why of Object.values(EXCEPTIONS)) assert.match(why, /^until /u);
});

test("what Settings shows of the training data is translated", () => {
  for (const language of ["en", "es", "ar", "hi", "ta"]) {
    const words = JSON.parse(readFileSync(new URL(`../../subsystems/web-runtime/apps/system-ui-server/src/client/i18n/${language}.json`, import.meta.url), "utf8"));
    for (const { data } of [...Object.values(MODEL_RIGHTS), ...Object.values(IMAGE_MODEL_RIGHTS)]) assert.ok(words[data.about], `${language}: ${data.about}`);
  }
});

test("the weekly check finds a page that is gone, and a silent server is no wrong entry", async () => {
  const run = (status) => checkRightsAddresses({ rights: { m: free }, fetchImpl: async () => new Response("", { status }) });
  assert.deepEqual(await run(200), { wrong: [], unknown: [] });
  assert.equal((await run(404)).wrong.length, 1);
  assert.equal((await run(503)).unknown.length, 1);
});

test("limits are told in words", () => {
  assert.deepEqual(limitsOf({ ...research, limit: revenue.limit }).map((limit) => limit.kind), ["revenue", "research-data"]);
});
