// The jobs of Settings' account, network and storage pages (qualification/part-a.json): each one's method exists for
// the Assistant and takes the input written there, its page exists and its test names the method. What is written
// down as no job of the Assistant is closed for that reason in the code. The cards of those that ask: asks-a-person.test.js.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { getRpcMethods } from "../../user-session-server/src/runtime-kit/ComponentMetadata.js";

const root = new URL("../../../../../", import.meta.url);
const server = new URL("../../system-ui-server/", import.meta.url);
const plan = JSON.parse(await readFile(new URL("./qualification/part-a.json", import.meta.url), "utf8"));
const catalogue = JSON.parse(await readFile(new URL("project/agent-contracts/generated/catalogue.json", root), "utf8"));
/** A job done with a control of the page: what the catalogue says about that control. */
const controlOf = (job) => (job.execution.kind === "semantic-control" ? catalogue.entries.find(({ id }) => id === `ui:org.appmage.Settings:${job.execution.reference}`) : null);
const metadataOf = async (reference) => {
  const [name, method] = reference.split(".");
  return getRpcMethods((await import(new URL(`src/server/rpc/${name}.js.transpiled.mjs`, server))).default).get(method);
};

test("every job names a method the Assistant may call, with an input that method takes", async () => {
  for (const job of plan.jobs) {
    const control = job.execution.kind === "semantic-control";
    if (control) assert.ok(controlOf(job), `${job.id}: ${job.execution.reference}`);
    for (const reference of [...(control ? [] : [job.execution.reference]), job.verification.reference]) {
      const metadata = await metadataOf(reference);
      assert.ok(metadata, `${job.id}: ${reference}`);
      assert.notEqual(metadata.agent, false, `${job.id}: ${reference} is a person's only`);
    }
    if (control) continue;
    const { schema } = await metadataOf(job.execution.reference);
    const checked = schema?.safeParse(job.execution.input);
    if (checked) assert.ok(checked.success || (job.execution.input === undefined && schema.safeParse({}).success), `${job.id}: ${JSON.stringify(checked.error?.issues)}`);
  }
});

test("every job names its page and a test that runs its method", async () => {
  for (const job of plan.jobs) {
    assert.ok(job.id.startsWith(`${job.page}-`), job.id);
    assert.ok((await readFile(new URL(job.test, root), "utf8")).includes(job.execution.reference.split(".")[1]), `${job.id}: ${job.test}`);
  }
});

test("what is no job of the Assistant is closed in the method's own declaration, for the same reason", async () => {
  for (const entry of plan.unsupportedJobs) {
    for (const reference of entry.methods) {
      const metadata = await metadataOf(reference);
      assert.deepEqual([metadata?.agent, metadata?.closed], [false, entry.closed], `${entry.id}: ${reference}`);
    }
  }
});

test("every job says the risk its method has in the catalogue", async () => {
  const says = { outward: "external-write" }; // the plan's word for it
  const risks = new Map(catalogue.sources.rpc.methods.map(({ id, risk }) => [id, risk]));
  for (const job of plan.jobs) {
    const risk = controlOf(job)?.risk || risks.get(job.execution.reference);
    assert.ok(risk, `${job.id}: ${job.execution.reference}`);
    assert.equal(job.permission, says[risk] || risk, job.id);
  }
});
