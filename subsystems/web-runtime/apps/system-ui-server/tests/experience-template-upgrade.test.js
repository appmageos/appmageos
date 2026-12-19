import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import ExperienceRuntimeService from "../src/server/services/ExperienceRuntimeService.js";

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "exp-upgrade-"));
  const tpl = path.join(root, "template"), proj = path.join(root, "project");
  for (const d of [tpl, proj]) await fs.mkdir(path.join(d, "src/entrypoints"), { recursive: true });
  await fs.mkdir(path.join(tpl, "assets/sounds"), { recursive: true });
  await fs.writeFile(path.join(tpl, "experience.yaml"), "entrypoints:\n  old:\n    file: src/entrypoints/old.js\n  fresh:\n    file: src/entrypoints/fresh.js\n    title: Fresh\n");
  await fs.writeFile(path.join(tpl, "src/entrypoints/old.js"), "// template old v2\n");
  await fs.writeFile(path.join(tpl, "src/entrypoints/fresh.js"), "// brand new\n");
  await fs.writeFile(path.join(tpl, "assets/sounds/ding.wav"), Buffer.from([1, 2, 3, 4]));
  await fs.writeFile(path.join(proj, "experience.yaml"), "# my notes stay\nentrypoints:\n  old:\n    file: src/entrypoints/old.js\n");
  await fs.writeFile(path.join(proj, "src/entrypoints/old.js"), "// MY EDITED old\n");
  const svc = Object.create(ExperienceRuntimeService.prototype);
  svc._templateRoot = tpl;
  svc.log = { warn() {} };
  return { svc, tpl, proj };
}

test("new template files and entrypoints reach an existing project; user files are never overwritten", async () => {
  const { svc, proj } = await fixture();
  const r = await svc._mergeTemplateAdditions(proj, { templateId: "t", templateVersion: "1" });
  assert.deepEqual(r.summary.addedEntrypoints, ["fresh"]);
  assert.ok(r.summary.addedFiles.includes("src/entrypoints/fresh.js") && r.summary.addedFiles.includes("assets/sounds/ding.wav"));
  assert.equal(await fs.readFile(path.join(proj, "src/entrypoints/old.js"), "utf8"), "// MY EDITED old\n");   // untouched
  assert.deepEqual(r.summary.differsFromTemplate, ["src/entrypoints/old.js"]);                                  // reported, not changed
  const yaml = await fs.readFile(path.join(proj, "experience.yaml"), "utf8");
  assert.match(yaml, /# my notes stay/);                                                                          // user comment survived
  assert.match(yaml, /fresh:/);
  assert.equal((await fs.readFile(path.join(proj, "assets/sounds/ding.wav"))).length, 4);                         // binary copied intact
  assert.equal(r.provenance.upgrades.length, 1);
});

test("AGENT.md refreshes only when the user never edited it", async () => {
  const { svc, tpl, proj } = await fixture();
  const crypto = await import("node:crypto");
  const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
  await fs.writeFile(path.join(tpl, "AGENT.md"), "guide v2");
  await fs.writeFile(path.join(proj, "AGENT.md"), "guide v1");
  const unedited = await svc._mergeTemplateAdditions(proj, { agentGuideSha: sha("guide v1") });
  assert.equal(unedited.summary.refreshedAgentGuide, true);
  assert.equal(await fs.readFile(path.join(proj, "AGENT.md"), "utf8"), "guide v2");
  await fs.writeFile(path.join(tpl, "AGENT.md"), "guide v3");
  await fs.writeFile(path.join(proj, "AGENT.md"), "guide v2 EDITED BY USER");
  const edited = await svc._mergeTemplateAdditions(proj, unedited.provenance);
  assert.equal(edited.summary.refreshedAgentGuide, false);
  assert.equal(await fs.readFile(path.join(proj, "AGENT.md"), "utf8"), "guide v2 EDITED BY USER");
  assert.ok(edited.summary.differsFromTemplate.includes("AGENT.md"));
});

test("the upgrade is idempotent", async () => {
  const { svc, proj } = await fixture();
  const first = await svc._mergeTemplateAdditions(proj, { templateId: "t", templateVersion: "1" });
  const second = await svc._mergeTemplateAdditions(proj, first.provenance);
  assert.deepEqual(second.summary.addedFiles, []);
  assert.deepEqual(second.summary.addedEntrypoints, []);
  assert.equal(second.provenance.upgrades.length, 1);
});

test("listing experiences without a project lists the person's own default project", async () => {
  const { svc, proj } = await fixture();
  svc.ensureDefaultProject = async () => ({ path: proj, id: "default" });
  const listed = await svc.listEntryPoints({});
  const ids = JSON.stringify(listed);
  assert.match(ids, /"old"/u);
});
