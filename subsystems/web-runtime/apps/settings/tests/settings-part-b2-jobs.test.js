// The jobs of the pages Users, My Account, Disks, Storage, Subsystems, Device Name, Environment and Recent Changes
// (qualification/part-b2.json): each one's method exists for the Assistant and takes the input written there, and its
// test runs that method. What is written down as no job of the Assistant is
// closed for that reason in the code. The cards of those that ask a person each time: asks-a-person.test.js.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { getRpcMethods } from "../../user-session-server/src/runtime-kit/ComponentMetadata.js";

const root = new URL("../../../../../", import.meta.url);
const server = new URL("../../system-ui-server/", import.meta.url);
const plan = JSON.parse(await readFile(new URL("./qualification/part-b2.json", import.meta.url), "utf8"));
const catalogue = JSON.parse(await readFile(new URL("project/agent-contracts/generated/catalogue.json", root), "utf8"));
const metadataOf = async (reference) => {
  const [name, method] = reference.split(".");
  return getRpcMethods((await import(new URL(`src/server/rpc/${name}.js.transpiled.mjs`, server))).default).get(method);
};
/** A command of Settings itself, as the catalogue has it. */
const commandOf = (job) => (job.execution.kind === "semantic-command" ? catalogue.entries.find(({ id }) => id.endsWith(job.execution.reference) && id.startsWith("app:org.appmage.Settings")) : null);
const forThePersonsPage = ({ pageOnly }, input) => (typeof pageOnly === "function" ? pageOnly(input) !== false : pageOnly === true);

test("every job names a method the Assistant may call, with an input that method takes", async () => {
  for (const job of plan.jobs) {
    if (job.execution.kind === "semantic-command") { assert.equal(commandOf(job)?.asksPerson, job.asksPerson, job.id); continue; }
    for (const reference of [job.execution.reference, job.verification.reference]) {
      const metadata = await metadataOf(reference);
      assert.ok(metadata, `${job.id}: ${reference}`);
      assert.notEqual(metadata.agent, false, `${job.id}: ${reference} is a person's only`);
    }
    const metadata = await metadataOf(job.execution.reference), { input } = job.execution;
    if (!job.asksPerson) assert.equal(forThePersonsPage(metadata, input || {}), false, `${job.id}: this input is a person's only`);
    const checked = metadata.schema?.safeParse(input);
    if (checked) assert.ok(checked.success || (input === undefined && metadata.schema.safeParse({}).success), `${job.id}: ${JSON.stringify(checked.error?.issues)}`);
    for (const name of Object.keys(input || {})) assert.ok(name in checked.data, `${job.id}: the method has no input "${name}"`);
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
    const risk = commandOf(job)?.risk || risks.get(job.execution.reference);
    assert.ok(risk, `${job.id}: ${job.execution.reference}`);
    assert.equal(job.permission, says[risk] || risk, job.id);
  }
});
