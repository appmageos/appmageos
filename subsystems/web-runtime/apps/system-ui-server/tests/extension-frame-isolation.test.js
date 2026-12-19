// Audit F6: an `ext:` extension frame (a person- or Assistant-made widget or applet) never
// receives the OS session token and cannot reach `/rpc`. Four layers hold that, and each is checked:
// 1. the shell injects the token script into the top frame only (bridge.rs `inject_token_scoped`),
// 2. the desktop builds the frame with `sandbox="allow-scripts"` only (opaque origin, no storage),
// 3. the frame's markup carries a CSP with `default-src 'none'` and no network directive,
// 4. the gateway refuses any request from an opaque origin (`Origin: null`), even with a token.
// The live WebKit behaviour (no token inside a sandboxed srcdoc frame) is checked on an instance with
// `os-cfg ui eval`.
import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { EXTENSION_CSP, wrapExtensionHtml } from "../src/server/desktop/UserExtensions.js";
import { originAllowed } from "../../user-session-server/src/gateway/CallerIdentity.js";

const root = path.resolve(import.meta.dir, "../../../../..");
const bridgeSource = process.env.TASK680_BRIDGE_SOURCE || path.join(root, "subsystems/web-runtime/shell/src/bridge.rs");
const frameSource = path.join(root, "subsystems/web-runtime/apps/desktop-shell/src/client/components/extensions/ExtensionFrame.js");

/** The body of one Rust function, from its signature to the next top-level `pub fn`/`fn`. */
function rustFunction(source, name) {
  const start = source.indexOf(`pub fn ${name}(`);
  expect(start).toBeGreaterThanOrEqual(0);
  const next = source.slice(start + 1).search(/\n(?:pub )?fn /u);
  return next < 0 ? source.slice(start) : source.slice(start, start + 1 + next);
}

test("the shell injects the session token into the top frame only, never into subframes", async () => {
  const source = await readFile(bridgeSource, "utf8");
  // every token injection path ends in inject_token_scoped
  expect(rustFunction(source, "inject_token")).toMatch(/inject_token_scoped\(/u);
  const body = rustFunction(source, "inject_token_scoped");
  expect(body).toMatch(/AIOS_OS_TOKEN/u);
  const frames = [...body.matchAll(/UserContentInjectedFrames::(\w+)/gu)].map((match) => match[1]);
  expect(frames).toEqual(["TopFrame"]);
  // no other script in the shell sources carries the token
  const scripts = source.split(/UserScript::new\(/u).slice(1);
  for (const script of scripts.filter((chunk) => /AIOS_OS_TOKEN|osSessionToken|appmage_session/u.test(chunk.slice(0, 200)))) {
    expect(script).toMatch(/^[^;]*TopFrame/u);
  }
});

test("an ext: frame is sandboxed with scripts only: opaque origin, no same-origin storage or token", async () => {
  const source = await readFile(frameSource, "utf8");
  const sandboxes = [...source.matchAll(/setAttribute\("sandbox",\s*"([^"]*)"\)/gu)].map((match) => match[1]);
  expect(sandboxes).toEqual(["allow-scripts"]);
  expect(source).not.toMatch(/AIOS_OS_TOKEN|osSessionToken|postMessage\([^)]*token/iu);
});

test("an ext: frame's markup forbids every network request", () => {
  const html = wrapExtensionHtml("<script>fetch('/rpc')</script>");
  expect(html.indexOf("Content-Security-Policy")).toBeLessThan(html.indexOf("<script>fetch"));
  const directives = Object.fromEntries(EXTENSION_CSP.split(";").map((part) => part.trim().split(/\s+/u)).map(([name, ...values]) => [name, values]));
  expect(directives["default-src"]).toEqual(["'none'"]);
  for (const name of ["connect-src", "form-action", "frame-src", "child-src", "worker-src"]) expect(directives[name]).toBeUndefined();
  for (const values of Object.values(directives)) expect(values.some((value) => /^(?:\*|https?:|'self'|ws:|wss:)/u.test(value))).toBe(false);
});

test("the gateway refuses an opaque-origin caller, so a sandboxed frame cannot reach /rpc", () => {
  const req = (origin) => new Request("http://localhost:7070/rpc", { method: "POST", headers: { origin } });
  expect(originAllowed(req("null"), 7070)).toBe(false);
  expect(originAllowed(req("http://localhost:7070"), 7070)).toBe(true);
});
