// Audit F6: an `ext:` extension frame (a person- or Assistant-made widget or applet) never
// receives the OS session token and cannot reach `/rpc`. Four layers hold that, and each is checked:
// 1. the session is an HttpOnly cookie (session_cookie.rs): no script of any page holds the token,
// 2. the desktop builds the frame with `sandbox="allow-scripts"` only (opaque origin, no storage),
// 3. the frame's markup carries a CSP with `default-src 'none'` and no network directive,
// 4. the gateway refuses any request from an opaque origin (`Origin: null`), even with a token.
// The live WebKit behaviour (no token inside a sandboxed frame) is checked on an instance with
// `os-cfg ui eval`.
import { expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { EXTENSION_CSP, extensionFrameHandler, extensionFrameUrl, extensionsRoot, wrapExtensionHtml } from "../src/server/desktop/UserExtensions.js";
import { originAllowed } from "../../user-session-server/src/gateway/CallerIdentity.js";

const root = path.resolve(import.meta.dir, "../../../../..");
const bridgeSource = process.env.TASK680_BRIDGE_SOURCE || path.join(root, "subsystems/web-runtime/shell/src/bridge.rs");
const frameSource = path.join(root, "subsystems/web-runtime/apps/desktop-shell/src/client/components/extensions/ExtensionFrame.js");

test("the shell gives no page a script with the session token: it is a cookie no script can read", async () => {
  const folder = path.dirname(bridgeSource);
  const cookie = await readFile(path.join(folder, "session_cookie.rs"), "utf8");
  expect(cookie).toContain("cookie.set_http_only(true);");
  expect(cookie).toContain("cookie.set_same_site_policy(soup::SameSitePolicy::Strict);");
  for (const name of (await readdir(folder)).filter((file) => file.endsWith(".rs"))) {
    expect([name, /AIOS_OS_TOKEN|osSessionToken/u.test(await readFile(path.join(folder, name), "utf8"))]).toEqual([name, false]);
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

test("an ext: frame is a page of its own: sandboxed by its own answer, for installed extensions only", async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const home = await mkdtemp(path.join(tmpdir(), "ext-frame-"));
  try {
    const folder = path.join(extensionsRoot(home), "hello-test");
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, "extension.json"), JSON.stringify({ id: "hello-test", name: "Hello", kind: "widget", entry: "index.html" }));
    await writeFile(path.join(folder, "index.html"), "<p>hello</p>");
    const answer = async (url) => {
      const out = { status: 200, headers: {} };
      const res = { status(code) { out.status = code; return res; }, set(name, value) { out.headers[name] = value; return res; }, send(body) { out.body = body; return out; } };
      await extensionFrameHandler({ home: async () => home, packages: async () => null })({ query: Object.fromEntries(new URL(url, "http://x").searchParams) }, res);
      return out;
    };
    const good = await answer(extensionFrameUrl("hello-test", ":root{--c:red}</style><script>run()</script>"));
    expect(good.status).toBe(200);
    expect(good.headers["Content-Security-Policy"]).toBe(`sandbox allow-scripts; ${EXTENSION_CSP}`);
    expect(good.headers["X-Content-Type-Options"]).toBe("nosniff");
    expect(good.body).toContain("<p>hello</p>");
    expect(good.body).not.toContain("</style><script>run()");
    const refused = [...["../hello-test", "hello-test/..", "", "missing-one"].map((id) => extensionFrameUrl(id)), extensionFrameUrl("hello-test", "x".repeat(8193))];
    for (const url of refused) {
      const out = await answer(url);
      expect(out.status).toBeGreaterThanOrEqual(400);
      expect(out.headers).toMatchObject({ "Content-Security-Policy": `sandbox allow-scripts; ${EXTENSION_CSP}`, "X-Content-Type-Options": "nosniff" });
    }
  } finally { await rm(home, { recursive: true, force: true }); }
});
