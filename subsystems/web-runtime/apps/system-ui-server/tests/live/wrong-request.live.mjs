// A wrong request for each job of one app: it is refused in words a person can read, and nothing in the app changes.
// Then each job that only reads is asked by its command, and answers as before after the app was closed and opened. The app is a parameter; the jobs
// are the ones its qualification.json names for this script (without that, all), what each takes comes from the catalogue.
// A request is wrong by what is missing or has the wrong kind, so it asks for nothing even where nobody checks it.
// Jobs that need an administrator, send something out or destroy something are tried only when a value they need is
// missing. Run: just test-app-script <instance> <uid> system-ui-server/tests/live/wrong-request.live.mjs org.appmage.Files
// With ".all" after the app id also the jobs that the plan leaves out: each says why it can't be tried.
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { LiveApp } from "./live-app.mjs";

const APPS = "/usr/share/appmage/web-runtime/apps", CATALOGUE = "/usr/share/appmage/agent-contracts/catalogue.json";
const STRANGE = "appmage-no-such-field", CAREFUL = new Set(["destructive", "outward", "privileged"]);
/** Words of a program, not for a person: a stack, a raw object, the name of a check. */
const RAW = /\bundefined\b|\[object |\bat .+:\d+:\d+|ZodError|TypeError|ReferenceError|Cannot read propert|"code":\s*"invalid_type"/u;

/** A request that is wrong for this input, or null when every request would be right. */
function wrongInput(schema, risk) {
  if (schema?.required?.length) return {};
  if (CAREFUL.has(risk)) return null;
  if (["string", "number", "integer", "boolean"].includes(schema?.type)) return [[STRANGE]];
  const [name, given] = Object.entries(schema?.properties || {}).find(([, item]) => ["string", "number", "integer", "boolean", "array"].includes(item?.type)) || [];
  if (name) return { [name]: given.type === "array" ? { [STRANGE]: true } : [[STRANGE]] };
  return schema?.additionalProperties === false ? { [STRANGE]: true } : null;
}

/** The fields a method can't do without, read from its declared input ("z.object({ id: z.string(), all: z.boolean().optional() })"). */
function neededBy(given) {
  const expression = given || "";
  const start = expression.indexOf("z.object({");
  if (start !== 0) return [];
  const fields = [];
  let depth = 0, from = 10, quote = "";
  for (let at = 10; at < expression.length; at += 1) {
    const sign = expression[at];
    if (quote) { if (sign === quote && expression[at - 1] !== "\\") quote = ""; continue; }
    if (`"'\`/`.includes(sign)) { quote = sign; continue; }
    if ("([{".includes(sign)) depth += 1;
    if (depth === 0 && (sign === "," || sign === "}")) { fields.push(expression.slice(from, at).trim()); from = at + 1; if (sign === "}") break; }
    if (")]}".includes(sign)) depth -= 1;
  }
  return fields.filter((field) => /^[\w$]+\s*:/u.test(field) && !/\.(?:optional|default|nullish|catch)\(/u.test(field) && !/z\.(?:any|unknown)\(/u.test(field)).map((field) => field.split(":")[0].trim());
}
/** What a job's command or method takes, as far as a wrong request needs it. */
const inputOf = (item) => item?.inputSchema || { required: neededBy(item?.schemaExpression) };

const [, , uid, asked] = process.argv, every = asked.endsWith(".all"), appId = every ? asked.slice(0, -4) : asked;
const catalogue = JSON.parse(await readFile(CATALOGUE, "utf8")).sources, about = catalogue.apps.apps.find((item) => item.id === appId);
assert.ok(about, `The catalogue has no app ${appId}`);
let plan, title;
for (const folder of await readdir(APPS)) {
  const found = JSON.parse(await readFile(path.join(APPS, folder, "tests/qualification.json"), "utf8").catch(() => "null"));
  if (found?.appId !== appId) continue;
  plan = found; title = JSON.parse(await readFile(path.join(APPS, folder, "app.json"), "utf8")).name;
}
const named = plan?.qualification?.checks?.find((item) => item.id === "wrong-request")?.jobs;
const MEASURED = /\/health\/(level|label)$|^\/task-manager\.performance\//u;   // how busy the computer is: it moves by itself, but seldom while the app is watched
const jobs = (plan?.operationInventory?.jobs || []).filter((job) => every || !named || named.includes(job.id));
assert.ok(jobs.length, `${appId} has no list of jobs`);
const app = new LiveApp({ uid, appId, name: title });
const states = (about.states || []).map((item) => item.id);

/** What the app says of itself, without what changes by itself (two readings with nothing between them). */
const look = async () => {
  const all = {};
  for (const id of states) all[id] = await app.assistant("app.state.read", { id }).catch((error) => `refused: ${error.code || "no code"}`);
  return all;
};
const flat = (value, at = "", out = new Map()) => {
  if (value && typeof value === "object" && Object.keys(value).length) for (const [key, item] of Object.entries(value)) flat(item, `${at}/${key}`, out);
  else out.set(at, JSON.stringify(value));
  return out;
};
const differs = (a, b) => { const [one, two] = [flat(a), flat(b)]; return new Set([...new Set([...one.keys(), ...two.keys()])].filter((key) => one.get(key) !== two.get(key))); };

async function refused(job) {
  const { kind, reference, input } = job.execution || {};
  if (kind === "semantic-command" && reference === "app.state.read") return app.assistant(reference, { ...input, id: STRANGE });
  if (kind === "semantic-command") return app.assistant(reference, wrongInput(inputOf((about.commands || []).find((item) => item.id === reference)), job.permission));
  return app.rpc(reference, wrongInput(inputOf(catalogue.rpc.methods.find((item) => item.id === reference)), job.permission));
}
function cannot(job) {
  const { kind, reference } = job.execution || {};
  if (reference === "app.state.read") return null;
  const known = kind === "semantic-command" ? (about.commands || []).find((item) => item.id === reference) : kind === "rpc" ? catalogue.rpc.methods.find((item) => item.id === reference) : null;
  if (!known) return "The catalogue doesn't say what this job takes";
  const risk = [known.risk, job.permission].find((item) => CAREFUL.has(item)) || known.risk;
  return wrongInput(inputOf(known), risk) ? null : "It takes nothing that could be wrong, or a wrong request could do harm";
}

try {
  await app.startsClosed();
  const open = async () => {
    await app.rpc("DesktopAppRegistryRpc.launchApp", { id: appId });
    app.target = await app.until(async () => {
      const found = await app.cli(["ui", "resolve", "--app-id", appId, "--command", "app.menu.invoke"]);
      return Object.fromEntries(["appId", "surfaceKind", "windowInstanceId", "controllerInstanceId", "generation", "surface"].map((key) => [key, found[key]]));
    }, `${title} did not become ready`);
  };
  await open();
  const first = await look();
  await new Promise((done) => setTimeout(done, 3000));
  const moving = differs(first, await look());
  let before = await look();
  for (const job of jobs) {
    const why = cannot(job), name = `A wrong request: ${job.id}`;
    if (why) { app.notRun(name, { job: job.id, way: "failure" }, why); continue; }
    await app.test(name, { job: job.id, way: "failure" }, async () => {
      let error = null;
      try { await refused(job); } catch (caught) { error = caught; }
      let after = await look(), changed = [...differs(before, after)].filter((key) => !moving.has(key) && !MEASURED.test(key));
      // What goes on changing while nothing is asked, such as the load of the computer, is not this request's work.
      for (let round = 0; changed.length && round < 4; round += 1) {
        await new Promise((done) => setTimeout(done, 1500));
        const later = await look();
        for (const key of differs(after, later)) moving.add(key);
        after = later;
        changed = changed.filter((key) => !moving.has(key));
      }
      before = after;
      assert.ok(error, "A wrong request was accepted");
      assert.ok(String(error.message).trim().length > 8 && !RAW.test(error.message), `Not words for a person: ${String(error.message).slice(0, 200)}`);
      assert.deepEqual(changed, [], "Something in the app changed");
    });
  }
  // What reads without being told anything more, before and after the app was closed.
  const reading = [];
  for (const job of jobs.filter((item) => item.permission === "read" && !Object.keys(item.execution?.input || {}).some((key) => key !== "id"))) {
    const { kind, reference, input } = job.execution;
    const ask = () => (kind === "rpc" ? app.rpc(reference, input || {}) : app.assistant(reference, input || {}));
    const answer = await ask().catch(() => null);
    if (answer !== null) reading.push({ job, ask, answer });
  }
  for (const { job, answer } of reading) await app.test(`By command: ${job.id}`, { job: job.id, way: "assistant" }, async () => { assert.notEqual(answer, undefined, "It answered nothing"); });
  if (reading.length) {
    await app.close();
    await open();
    for (const { job, ask, answer } of reading) await app.test(`After closing and opening again: ${job.id}`, { job: job.id, way: "reopen" }, async () => {
      const now = await app.until(() => ask().catch(() => null), "It doesn't answer any more", 15_000);
      assert.equal(typeof now, typeof answer);
      if (answer && typeof answer === "object") {
        assert.equal(Array.isArray(now), Array.isArray(answer), "The answer has another form");
        if (!Array.isArray(answer)) assert.deepEqual(Object.keys(now).sort(), Object.keys(answer).sort(), "The answer has another form"); // a list may be longer now
      }
    });
  }
} finally { await app.finish(); }
