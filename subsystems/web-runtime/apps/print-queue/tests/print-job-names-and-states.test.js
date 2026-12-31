// docs/usage.md: each job shows its document, how it stands, and why it can't print.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { describeJob, getJobsRequest, printJobDetails, readJobsAnswer } from "../../system-ui-server/src/server/helpers/print-jobs.js";
import { PrintQueueModel } from "../src/client/PrintQueueModel.js";
import { OsPrintQueueApp } from "../src/client/components/OsPrintQueueApp.js";

/** Recorded from a real cupsd (2.4): one finished, one held, one cancelled and one more finished job. */
const RECORDED = Buffer.from("AgAAAAAAAAEBRwASYXR0cmlidXRlcy1jaGFyc2V0AAV1dGYtOEgAG2F0dHJpYnV0ZXMtbmF0dXJhbC1sYW5ndWFnZQACZW4hAAVsaW1pdAAEAAAB9AJCAAhqb2ItbmFtZQAOUmVjaG51bmcgTcOkcnohAAZqb2ItaWQABAAAAAEjAAlqb2Itc3RhdGUABAAAAAlEABFqb2Itc3RhdGUtcmVhc29ucwAYcHJvY2Vzc2luZy10by1zdG9wLXBvaW50RAAZam9iLXByaW50ZXItc3RhdGUtcmVhc29ucwAEbm9uZQJCAAhqb2ItbmFtZQAIaGVsZCBvbmUhAAZqb2ItaWQABAAAAAIjAAlqb2Itc3RhdGUABAAAAAREABFqb2Itc3RhdGUtcmVhc29ucwAYam9iLWhvbGQtdW50aWwtc3BlY2lmaWVkAkIACGpvYi1uYW1lAARnb25lIQAGam9iLWlkAAQAAAADIwAJam9iLXN0YXRlAAQAAAAHRAARam9iLXN0YXRlLXJlYXNvbnMAGHByb2Nlc3NpbmctdG8tc3RvcC1wb2ludAJCAAhqb2ItbmFtZQAKdG8gbm93aGVyZSEABmpvYi1pZAAEAAAABCMACWpvYi1zdGF0ZQAEAAAACUQAEWpvYi1zdGF0ZS1yZWFzb25zABhwcm9jZXNzaW5nLXRvLXN0b3AtcG9pbnREABlqb2ItcHJpbnRlci1zdGF0ZS1yZWFzb25zAARub25lAw==", "base64");

async function answering(reply, run) {
  const folder = await mkdtemp(path.join(os.tmpdir(), "print-jobs-")), socketPath = path.join(folder, "cups.sock"), asked = [];
  const server = http.createServer(async (request, response) => {
    const parts = []; for await (const part of request) parts.push(part);
    asked.push({ type: request.headers["content-type"], body: Buffer.concat(parts) });
    reply(response);
  });
  await new Promise(resolve => server.listen(socketPath, resolve));
  try { return await run(socketPath, asked); }
  finally { server.closeAllConnections?.(); await new Promise(resolve => server.close(resolve)); await rm(folder, { recursive: true }); }
}

test("the names and states come from the print system's own answer", async () => {
  await answering(response => response.end(RECORDED), async (socketPath, asked) => {
    const jobs = await printJobDetails({ user: "ada", socketPath });
    assert.deepEqual([...jobs], [
      [1, { title: "Rechnung März", state: "finished" }], [2, { title: "held one", state: "held" }],
      [3, { title: "gone", state: "cancelled" }], [4, { title: "to nowhere", state: "finished" }]
    ]);
    assert.equal(asked[0].type, "application/ipp");
    assert.deepEqual(asked[0].body, getJobsRequest("ada"));
    assert.match(asked[0].body.toString("latin1"), /requesting-user-name\0\x03ada/u, "the person's own documents are named only when CUPS knows who asks");
  });
});

test("a refusal, a cut answer and silence are failures, not an empty list", async () => {
  const refused = Buffer.from(RECORDED); refused.writeUInt16BE(0x0401, 2);
  assert.throws(() => readJobsAnswer(refused), { code: "PRINT_JOBS_REFUSED" });
  for (const end of [20, 100, RECORDED.length - 1]) assert.throws(() => readJobsAnswer(RECORDED.subarray(0, end)));
  await answering(response => { response.statusCode = 403; response.end(); }, socketPath => assert.rejects(printJobDetails({ user: "ada", socketPath }), { code: "PRINT_JOBS_REFUSED" }));
  await answering(() => {}, socketPath => assert.rejects(printJobDetails({ user: "ada", socketPath, timeout: 50 }), { code: "PRINT_SYSTEM_UNAVAILABLE" }));
});

test("a printer's trouble is told for a job that can't print, never for one that is done", () => {
  const job = (state, ...reasons) => ({ "job-id": [1], "job-name": ["Letter\n2"], "job-state": [state], "job-printer-state-reasons": reasons });
  assert.deepEqual(describeJob(job(5, "none", "media-empty-error")), { title: "Letter 2", state: "printing", reason: "paper-empty" });
  assert.equal(describeJob(job(3, "timed-out")).reason, "unreachable");
  const connecting = { ...job(5, "connecting-to-device"), "time-at-processing": [1000] };
  assert.deepEqual([describeJob(connecting, 1005).reason, describeJob(connecting, 1031).reason], [undefined, "unreachable"], "connecting is how a network print starts");
  assert.deepEqual(describeJob(job(9, "media-empty-warning")), { title: "Letter 2", state: "finished" });
  assert.deepEqual(describeJob({ "job-id": [1], "job-state": [8], "job-state-reasons": ["aborted-by-system", "document-format-error"] }), { state: "failed", reason: "document-problem" });
});

function rows(jobs) {
  const texts = [], icons = [];
  const node = (tag, cls, text) => { if (tag === "i") icons.push(cls); if (text) texts.push(text); return { dataset: {}, style: {}, setAttribute() {}, append() {}, replaceChildren() {}, addEventListener() {}, set innerHTML(html) { texts.push(html); } }; };
  const model = new PrintQueueModel({ printers: [{ name: "office", status: "ready" }], jobs });
  const app = Object.assign(Object.create(OsPrintQueueApp.prototype), { model, root: node(), el: node, releaseCommandBindings() {}, button: () => node() });
  app.t = (key, values = {}) => key.replace(/\{(\w+)\}/gu, (_all, name) => values[name]);
  app.renderContent();
  return { text: texts.join(" | "), icons, state: model.getJobs().jobs };
}

test("the row names the document, how it stands and why; a failure stands out", () => {
  const failed = { id: "office-7", printer: "office", owner: "ada", queueState: "completed", title: "<b>Tax</b>", state: "failed", reason: "document-problem" };
  const { text, icons, state } = rows([failed]);
  assert.match(text, /<strong data-i18n-skip>&lt;b&gt;Tax&lt;\/b&gt;<\/strong>.*Failed: The printer can&#0?39;t print this kind of document<\/span> · Job 7 · office · ada/u);
  assert.ok(icons.some(item => item.includes("exclamation-triangle")));
  assert.deepEqual([state[0].title, state[0].state, state[0].reason], ["<b>Tax</b>", "failed", "document-problem"], "the Assistant is told the same");
  const plain = rows([{ ...failed, title: undefined, state: "printing", reason: undefined, queueState: "not-completed" }]);
  assert.match(plain.text, /<strong data-i18n-skip>Job 7<\/strong><small>Printing · office · ada/u);
  assert.ok(!plain.icons.some(item => item.includes("exclamation-triangle")));
});
