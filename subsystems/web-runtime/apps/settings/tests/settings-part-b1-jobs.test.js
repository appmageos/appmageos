// The jobs of the pages AI Agent, AI Models, Avatar, Security, Firewall, Hardware and About
// (qualification/part-b1.json): each one's method exists for the Assistant and takes the input written there, and its
// test runs that method. What is written down as no job of the Assistant is
// closed for that reason in the code. The cards of those that ask a person each time: asks-a-person.test.js.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { getRpcMethods } from "../../user-session-server/src/runtime-kit/ComponentMetadata.js";

const root = new URL("../../../../../", import.meta.url);
const server = new URL("../../system-ui-server/", import.meta.url);
const plan = JSON.parse(await readFile(new URL("./qualification/part-b1.json", import.meta.url), "utf8"));
const metadataOf = async (reference) => {
  const [name, method] = reference.split(".");
  return getRpcMethods((await import(new URL(`src/server/rpc/${name}.js.transpiled.mjs`, server))).default).get(method);
};
const forThePersonsPage = ({ pageOnly }, input) => (typeof pageOnly === "function" ? pageOnly(input) !== false : pageOnly === true);

test("every job names a method the Assistant may call, with an input that method takes", async () => {
  for (const job of plan.jobs) {
    for (const reference of [job.execution.reference, job.verification.reference]) {
      const metadata = await metadataOf(reference);
      assert.ok(metadata, `${job.id}: ${reference}`);
      assert.notEqual(metadata.agent, false, `${job.id}: ${reference} is a person's only`);
    }
    const metadata = await metadataOf(job.execution.reference), { input } = job.execution;
    if (!job.asksPerson) assert.equal(forThePersonsPage(metadata, input || {}), false, `${job.id}: this input is a person's only`);
    const checked = metadata.schema?.safeParse(input);
    if (checked) assert.ok(checked.success || (input === undefined && metadata.schema.safeParse({}).success), `${job.id}: ${JSON.stringify(checked.error?.issues)}`);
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
  const catalogue = JSON.parse(await readFile(new URL("project/agent-contracts/generated/catalogue.json", root), "utf8"));
  const risks = new Map(catalogue.sources.rpc.methods.map(({ id, risk }) => [id, risk]));
  for (const job of plan.jobs) {
    const risk = risks.get(job.execution.reference);
    assert.ok(risk, `${job.id}: ${job.execution.reference}`);
    assert.equal(job.permission, says[risk] || risk, job.id);
  }
});
