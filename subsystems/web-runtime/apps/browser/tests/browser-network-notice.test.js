// The Browser's load-failed and certificate pages offer the network's sign-in page while
// the one connectivity signal says blocked (no "Proceed anyway" for that case), and a clock
// message for expired / not-yet-valid certificates when the clock looks wrong. The chrome pushes
// the state and the translated texts to the native engine; the engine decides in
// shell/src/network_notice.rs (Rust unit tests there) before its generic pages.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { BrowserNetworkNotice, NETWORK_NOTICE_ACTION, networkNoticePayload } from "../src/client/BrowserNetworkNotice.js";

const rust = await readFile(new URL("../../../shell/src/browser.rs", import.meta.url), "utf8");
const app = await readFile(new URL("../src/client/components/OsBrowserApp.js", import.meta.url), "utf8");

test("the payload carries the signal and every text translated", () => {
  const t = key => `«${key}»`;
  const blocked = networkNoticePayload({ state: "blocked", captivePortalUrl: "http://portal.test/", clockSuspect: false }, t);
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.captivePortalUrl, "http://portal.test/");
  const walk = value => (typeof value === "string" ? [value] : Object.values(value).flatMap(walk));
  for (const value of walk(blocked.text)) assert.match(value, /^«.+»$/u);
  const fine = networkNoticePayload({ state: "available", captivePortalUrl: "http://portal.test/", clockSuspect: true }, t);
  assert.equal(fine.blocked, false);
  assert.equal(fine.captivePortalUrl, null, "a portal address only while blocked");
  assert.equal(fine.clockSuspect, true);
  assert.equal(networkNoticePayload(null, t).blocked, false);
});

test("every connectivity change and language change reaches the engine; stop unsubscribes", () => {
  const sent = [];
  let listener = null;
  const notice = new BrowserNetworkNotice({ bus: { send: (action, payload) => sent.push([action, payload]) }, subscribe: l => { listener = l; return () => { listener = null; }; }, t: k => k }).start();
  listener({ state: "unavailable" });
  listener({ state: "blocked", captivePortalUrl: "http://portal.test/" });
  notice.push();
  assert.deepEqual(sent.map(([action, payload]) => [action, payload.blocked]), [[NETWORK_NOTICE_ACTION, false], [NETWORK_NOTICE_ACTION, true], [NETWORK_NOTICE_ACTION, true]]);
  notice.stop();
  assert.equal(listener, null);
});

test("the Browser starts it with its own connectivity helper and re-sends texts on a language change", () => {
  assert.match(app, /new BrowserNetworkNotice\(\{\s*bus: this\.bus, subscribe: listener => this\.onConnectivity\(listener\)/u);
  assert.match(app, /onLanguageChanged[\s\S]*?this\.networkNotice\?\.push\(\);/u);
  assert.match(app, /this\.networkNotice\?\.stop\(\);/u);
});

test("the engine accepts the notice and checks it before its generic error page and before Proceed anyway", () => {
  assert.match(rust, /\| "set_network_notice"/u, "allowlisted");
  assert.match(rust, /"set_network_notice" => \{\s*let next = crate::network_notice::NetworkNotice::from_json\(&data\);\s*crate::browser_downloads::set_offline\(next\.offline\(\)\);\s*let previous = state_clone\.network_notice\.replace\(next\);/u);
  const tls = rust.slice(rust.indexOf("connect_load_failed_with_tls_errors(move"));
  assert.ok(tls.indexOf("Failure::Certificate { time_invalid }") > 0);
  assert.ok(tls.indexOf("Failure::Certificate { time_invalid }") < tls.indexOf("certificate_page("), "decided before the Proceed page");
  assert.match(tls, /TlsCertificateFlags::EXPIRED \| gtk4::gio::TlsCertificateFlags::NOT_ACTIVATED/u);
  const load = rust.slice(rust.indexOf("content_wv.connect_load_failed(move"));
  assert.ok(load.indexOf("Failure::Load") > 0 && load.indexOf("Failure::Load") < load.indexOf("load_failed_page("), "decided before the generic page");
  assert.match(rust, /load_alternate_html\(&html, uri, Some\(uri\)\)/u);
});
