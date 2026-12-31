import http from "node:http";
import https from "node:https";
import { accountServerUrl } from "./accountPrivacy.js";
import { providerAnswerError } from "./accountFailure.js";

const NO_ANSWER = /^(?:ConnectionRefused|FailedToOpenSocket)$/u; // Bun's names for ECONNREFUSED

/**
 * One request to an account's server (JSON, WebDAV, files). Returns { status, headers (lower case), body: Buffer, text } for every
 * answer below 400, so a 207 is an answer, and a redirect is one too: it is never followed, because the request carries a
 * password or a token. Anything else throws: an answer from 400 up with `.status` (providerAnswerError), `.text` and `.headers`; no answer without
 * `.status`, with the system's `.code` (ECONNREFUSED, ETIMEDOUT, …); more than `maxBytes` with the code TOO_LARGE.
 * The address must be https, or http on the local network (accountServerUrl).
 */
export async function accountHttp(address, { method = "GET", headers = {}, body = null, timeoutMs = 15_000, maxBytes = 32 * 1024 * 1024, ca = undefined } = {}) {
  const url = accountServerUrl(address), bytes = body === null || body === undefined ? null : Buffer.from(body);
  const answer = await new Promise((resolve, reject) => {
    let over = false;
    const fail = (error) => { if (over) return; over = true; reject(error); request.destroy(); };
    const request = (url.protocol === "https:" ? https : http).request(url, {
      method, ca, timeout: timeoutMs,
      headers: { "User-Agent": "AppMageOS-AccountService/1.0", ...headers, ...(bytes ? { "Content-Length": bytes.length } : {}) }
    }, (response) => {
      const chunks = [];
      let size = 0;
      response.on("data", (chunk) => {
        size += chunk.length;
        if (size > maxBytes) fail(Object.assign(new Error("The server's answer is too large"), { code: "TOO_LARGE" })); else chunks.push(chunk);
      });
      response.on("error", fail);
      response.on("aborted", () => fail(Object.assign(new Error("The server closed the connection"), { code: "ECONNRESET" })));
      response.on("end", () => { if (!over) { over = true; resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }); } });
    });
    request.on("error", (error) => fail(NO_ANSWER.test(error?.code || "") ? Object.assign(new Error(error.message), { code: "ECONNREFUSED", cause: error }) : error));
    request.on("timeout", () => fail(Object.assign(new Error("Request timed out"), { name: "TimeoutError", code: "ETIMEDOUT" })));
    request.end(bytes || undefined);
  });
  Object.defineProperty(answer, "text", { get() { return this.body.toString("utf8"); } });
  if (answer.status < 400) return answer;
  let json = null;
  try { json = JSON.parse(answer.text); } catch { /* XML, HTML or nothing: the status says it */ }
  throw Object.assign(providerAnswerError(answer.status, json, answer.headers), { text: answer.text, headers: answer.headers });
}
