// The final-render gate (src/server/qa/StudioQa.renderGate): a failing QA report refuses a final render with
// STUDIO_QA_FAILED; an override with a reason lets it through and is logged; a different engine refuses too.
import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { renderGate, engineActual } from "../src/server/qa/StudioQa.js";

class StudioError extends Error { constructor(code, message, details) { super(message); this.code = code; this.details = details; } }
const quiet = { info() {}, warn() {}, debug() {}, error() {} };
const state = { revision: "rev1", errors: [], presentation: { qa: { rules: "film" } }, document: { id: "d", formats: [{ id: "wide", width: 1920, height: 1080 }] } };
const check = (id, status) => ({ id, title: id, status, findings: status === "fail" ? [{ severity: "fail", message: "bad", at: 1 }] : [], meta: {} });

async function setup(checks, { revision = "rev1" } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "studio-gate-"));
  await mkdir(path.join(dir, "renders", "qa"), { recursive: true });
  await writeFile(path.join(dir, "renders", "qa", "latest-wide.json"), JSON.stringify({ revision, rules: "film", pass: !checks.some(c => c.status === "fail"), checks }));
  const ran = [];
  const service = { log: quiet, qaRan: ran, open: async () => ({ dir }), registry: {}, renderList: async () => [] };
  return { dir, service, doc: { dir } };
}

describe("render gate", () => {
  test("a failing report of this revision refuses the final render", async () => {
    const { service, doc } = await setup([check("captions", "pass"), check("camera", "fail")]);
    const err = await renderGate(service, StudioError, doc, state, { project: "d" }).catch(e => e);
    expect(err.code).toBe("STUDIO_QA_FAILED");
    expect(err.details.blockers).toEqual(["camera: 1 failing"]);
  });
  test("an override with a reason passes and is logged with the blockers", async () => {
    const { service, doc, dir } = await setup([check("camera", "fail")]);
    const r = await renderGate(service, StudioError, doc, state, { project: "d", override: { reason: "owner accepts the 1.9x opener for this cut" }, actor: "owner" });
    expect(r.passed).toBe(false);
    const log = (await readFile(path.join(dir, "renders", "qa", "overrides.jsonl"), "utf8")).trim().split("\n").map(l => JSON.parse(l));
    expect(log[0]).toMatchObject({ actor: "owner", revision: "rev1", blockers: ["camera: 1 failing"] });
  });
  test("a passing report passes; a different committed engine refuses", async () => {
    const { service, doc } = await setup([check("captions", "pass"), check("look", "warn")]);
    expect((await renderGate(service, StudioError, doc, state, { project: "d" })).passed).toBe(true);
    const actual = await engineActual();
    expect(actual).toMatch(/^[0-9a-f]{16}$/);
    const err = await renderGate(service, StudioError, doc, state, { project: "d", expectEngine: "0000000000000000" }).catch(e => e);
    expect(err.code).toBe("STUDIO_QA_FAILED");
    expect(err.details.blockers[0]).toMatch(/^engine:/);
    expect((await renderGate(service, StudioError, doc, state, { project: "d", expectEngine: actual })).passed).toBe(true);
  });
});
