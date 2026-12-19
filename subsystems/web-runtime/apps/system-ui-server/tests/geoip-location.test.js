// The time zone guess may use Ubuntu's location lookup. First-Run spec §2: only
// while the connectivity signal is `available`, one request with a deadline, no retry loop (one more
// try on the next change to available), the answer validated and kept for the boot, and nothing
// but a code logged (never the address or position the lookup returns).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { GeoipLocation, parseGeoipXml, GEOIP_URL, GEOIP_DEADLINE_MS } from "../src/server/helpers/geoip-location.js";
import RegionService, { formatLocaleNames } from "../src/server/services/RegionService.js";

// The lookup's answer as served on 2026-12-16 (address and position replaced).
const XML = '<?xml version="1.0" encoding="UTF-8"?><Response><Ip>203.0.113.7</Ip><Status>OK</Status><CountryCode>IN</CountryCode><CountryCode3>Unknown</CountryCode3><CountryName>India</CountryName><RegionCode>TN</RegionCode><RegionName>Tamil Nadu</RegionName><City>Chennai</City><ZipPostalCode>600001</ZipPostalCode><Latitude>13.0878</Latitude><Longitude>80.2785</Longitude><AreaCode>0</AreaCode><TimeZone>Asia/Kolkata</TimeZone></Response>';
const PORTAL = "<!DOCTYPE html><html><body><form>Sign in to Hotel Wi-Fi</form></body></html>";

function harness({ state = "available", respond = () => ({ ok: true, status: 200, text: async () => XML }), cacheFile = null } = {}) {
  const calls = [], logs = [], listeners = new Set();
  let current = { state };
  const geo = new GeoipLocation({
    connectivity: async () => current,
    onConnectivity: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    fetchImpl: async (url, options) => { calls.push({ url, options }); return respond(calls.length, options); },
    cacheFile,
    log: { info: (event, data) => logs.push({ event, ...data }), debug() {} },
    deadlineMs: 50,
  });
  return {
    geo, calls, logs, listeners,
    async change(next) { current = { state: next }; for (const fn of [...listeners]) fn(current); await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r)); },
  };
}

test("the lookup's XML gives the zone and country; anything else is no answer", () => {
  assert.deepEqual(parseGeoipXml(XML), { timezone: "Asia/Kolkata", countryCode: "IN" });
  assert.equal(parseGeoipXml(PORTAL), null, "a network sign-in page is not an answer");
  assert.equal(parseGeoipXml(XML.replace("<Status>OK</Status>", "<Status>ERROR</Status>")), null);
  assert.equal(parseGeoipXml(XML.replace("Asia/Kolkata", "Unknown")), null);
  assert.equal(parseGeoipXml(XML.replace("Asia/Kolkata", "../../etc/passwd")), null);
  assert.deepEqual(parseGeoipXml(XML.replace("<CountryCode>IN</CountryCode>", "<CountryCode>None</CountryCode>")), { timezone: "Asia/Kolkata", countryCode: "" });
  assert.equal(GEOIP_URL, "https://geoip.ubuntu.com/lookup");
  assert.equal(GEOIP_DEADLINE_MS, 5000);
});

test("online: one request with a deadline, the answer kept, only a code logged", async () => {
  const h = harness();
  assert.deepEqual(await h.geo.lookup(), { timezone: "Asia/Kolkata", countryCode: "IN" });
  assert.deepEqual(await h.geo.lookup(), { timezone: "Asia/Kolkata", countryCode: "IN" });
  assert.equal(h.calls.length, 1, "asked once a boot");
  assert.equal(h.calls[0].url, GEOIP_URL);
  assert.ok(h.calls[0].options.signal instanceof AbortSignal, "the request has a deadline");
  assert.deepEqual(h.logs, [{ event: "geoip.lookup", code: "ok" }]);
  assert.doesNotMatch(JSON.stringify(h.logs), /203\.0\.113|13\.08|80\.27|Chennai|Kolkata/u, "no address, position or place in the log");
});

test("offline or behind a sign-in page nothing is sent; one try when the signal says available", async () => {
  for (const state of ["unavailable", "blocked", "unknown", "degraded"]) {
    const h = harness({ state });
    assert.equal(await h.geo.lookup(), null, state);
    assert.equal(await h.geo.lookup(), null);
    assert.equal(h.calls.length, 0, `${state}: no request`);
    assert.equal(h.listeners.size, 1, "one try armed, not one per question");
    await h.change("blocked");
    assert.equal(h.calls.length, 0, "a change to another offline state sends nothing");
    await h.change("available");
    assert.equal(h.calls.length, 1, "back online: one request");
    assert.deepEqual(await h.geo.lookup(), { timezone: "Asia/Kolkata", countryCode: "IN" });
    assert.equal(h.listeners.size, 0);
  }
});

test("a failure is not retried in a loop: one more try on the next change to available, then none", async () => {
  const h = harness({ respond: () => ({ ok: false, status: 503, text: async () => "" }) });
  assert.equal(await h.geo.lookup(), null);
  assert.equal(await h.geo.lookup(), null, "asking again waits for the network to change");
  assert.equal(h.calls.length, 1);
  await h.change("unavailable");
  await h.change("available");
  assert.equal(h.calls.length, 2, "one more try");
  await h.change("unavailable");
  await h.change("available");
  assert.equal(await h.geo.lookup(), null);
  assert.equal(h.calls.length, 2, "and no more this boot");
  assert.deepEqual(h.logs.map((l) => l.code), ["http-503", "http-503"]);
});

test("a request that does not answer ends at the deadline", async () => {
  const h = harness({ respond: (n, options) => new Promise((_, reject) => options.signal.addEventListener("abort", () => reject(Object.assign(new Error("t"), { name: "TimeoutError" })))) });
  const started = Date.now();
  assert.equal(await h.geo.lookup(), null);
  assert.ok(Date.now() - started < 1000, "ends at the deadline");
  assert.equal(h.logs[0].code, "timeout");
  const slowBody = harness({ respond: () => ({ ok: true, status: 200, text: () => new Promise(() => {}) }) });
  assert.equal(await slowBody.geo.lookup(), null, "a body that never ends also ends at the deadline");
  assert.equal(slowBody.logs[0].code, "timeout");
  const portal = harness({ respond: () => ({ ok: true, status: 200, text: async () => PORTAL }) });
  assert.equal(await portal.geo.lookup(), null);
  assert.equal(portal.logs[0].code, "invalid");
});

test("the boot's answer is kept in the runtime directory, without the address", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "geoip-"));
  const cacheFile = path.join(dir, "appmage", "location-guess.json");
  const first = harness({ cacheFile });
  await first.geo.lookup();
  assert.deepEqual(JSON.parse(await readFile(cacheFile, "utf8")), { timezone: "Asia/Kolkata", countryCode: "IN" });
  const restarted = harness({ cacheFile, state: "unavailable" });
  assert.deepEqual(await restarted.geo.lookup(), { timezone: "Asia/Kolkata", countryCode: "IN" }, "a session server restart keeps it");
  assert.equal(restarted.calls.length, 0);
  await writeFile(cacheFile, "<html>");
  const broken = harness({ cacheFile, state: "unavailable" });
  assert.equal(await broken.geo.lookup(), null);
});

test("RegionService asks through the connectivity signal", async () => {
  const service = Object.create(RegionService.prototype);
  service.log = { info() {}, debug() {} };
  let listener = null;
  service.appServer = { getService: async () => ({ getConnectivity: async () => ({ state: "unavailable" }), onConnectivity: (fn) => { listener = fn; return () => { listener = null; }; } }) };
  await service.initialize();
  service.geo.fetchImpl = async () => { throw new Error("must not be called offline"); };
  assert.equal(await service.guessLocation(), null);
  await new Promise((r) => setImmediate(r));
  assert.equal(typeof listener, "function", "waits on the signal's own event");
});

test("the format locales are the system's generated country locales, one spelling each", () => {
  assert.deepEqual(formatLocaleNames("C\nC.utf8\nPOSIX\nen_IN\nen_IN.utf8\nen_US.utf8\nes_MX.utf8\nta_IN\nca_ES.utf8@valencia\n"),
    ["ca_ES.UTF-8@valencia", "en_IN.UTF-8", "en_US.UTF-8", "es_MX.UTF-8", "ta_IN.UTF-8"]);
});
