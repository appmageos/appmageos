// One weather source for the whole OS (helpers/weather-source.js), like the one OSPortal URL rule:
// Open-Meteo's address was written into three places (ExtensionDataFeeds.js, OsDesktopCanvas.js,
// weather-forecast.js), so a showcase take could not be given a fixed forecast. Every weather read
// goes through WeatherSource now; a fixture source gives the same weather every time on dev images.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WeatherSource, datedDaily, openMeteoForecastUrl } from "../src/server/helpers/weather-source.js";
import { desktopPlace, weatherForecast } from "../src/server/helpers/weather-forecast.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../..");
const RESOLVER = "subsystems/web-runtime/apps/system-ui-server/src/server/helpers/weather-source.js";
// Weather services' API hosts. Naming one anywhere but the resolver is a second, unswitchable source.
const WEATHER_HOSTS = /\b(?:[a-z-]+\.)*(?:open-meteo\.com|openweathermap\.org|wttr\.in|api\.weather\.gov|weatherapi\.com|api\.met\.no|tomorrow\.io|weatherbit\.io|visualcrossing\.com|accuweather\.com)\b/iu;
const CODE = /\.(?:m?js|cjs|ts|rs|py|sh|html)$/u;

test("no file but the weather source names a weather service's address", () => {
  const files = execFileSync("git", ["ls-files", "-z", "subsystems", "scripts", "mkosi.extra"], { cwd: REPO, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
    .split("\0").filter((file) => CODE.test(file) && !file.includes("/node_modules/") && !file.endsWith(".transpiled.mjs") && file !== RESOLVER);
  const offenders = [];
  for (const file of files) {
    let text;
    try { text = fs.readFileSync(path.join(REPO, file), "utf8"); } catch { continue; }
    text.split("\n").forEach((line, i) => { if (WEATHER_HOSTS.test(line)) offenders.push(`${file}:${i + 1}`); });
  }
  assert.deepEqual(offenders, [], "use WeatherSource (server) or WeatherRpc.current/forecast (clients) instead");
  assert.match(fs.readFileSync(path.join(REPO, RESOLVER), "utf8"), WEATHER_HOSTS, "the resolver itself still holds the default");
});

const FORECAST = { current: { temperature_2m: 30.4, apparent_temperature: 33, weather_code: 0, wind_speed_10m: 7, is_day: 1 },
  daily: { time: ["2026-12-12", "2026-12-13"], weather_code: [61, 3], temperature_2m_max: [24, 26], temperature_2m_min: [18, 17], precipitation_probability_max: [60, 20] } };

function fixtureFile(data) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "weather-source-"));
  const file = path.join(dir, "fixture.json");
  fs.writeFileSync(file, JSON.stringify(data));
  return { dir, file, state: path.join(dir, "weather-source.json") };
}

test("open-meteo is the default: the forecast is fetched from it for the place and fields asked", async () => {
  const urls = [];
  const source = new WeatherSource({ fetch: async (url) => { urls.push(url); return { ok: true, json: async () => FORECAST }; }, env: {}, isDev: async () => true });
  assert.deepEqual(await source.resolve(), { source: "open-meteo", from: "default" });
  const data = await source.forecast({ latitude: 17.385, longitude: 78.4867, current: ["temperature_2m"], daily: ["temperature_2m_max"], forecastDays: 1 });
  assert.equal(data.source, "open-meteo");
  assert.equal(urls.length, 1);
  assert.equal(urls[0], openMeteoForecastUrl({ latitude: 17.385, longitude: 78.4867, current: ["temperature_2m"], daily: ["temperature_2m_max"], forecastDays: 1 }));
  assert.match(urls[0], /latitude=17\.385&longitude=78\.4867&current=temperature_2m&daily=temperature_2m_max&forecast_days=1&timezone=auto$/u);
});

test("a fixture gives the same forecast every time on a dev image, never touching the network", async () => {
  const { dir, file, state } = fixtureFile({ place: { name: "Bengaluru", country: "India", latitude: 12.97, longitude: 77.59 }, ...FORECAST });
  try {
    const fetch = async () => { throw new Error("no network in a fixture take"); };
    const env = new WeatherSource({ fetch, env: { APPMAGE_WEATHER_SOURCE: "fixture", APPMAGE_WEATHER_FIXTURE: file }, isDev: async () => true });
    assert.deepEqual(await env.resolve(), { source: "fixture", file, from: "env" });
    const out = await weatherForecast({ place: "anywhere", when: "weekend", source: env });
    assert.equal(out.place, "Bengaluru, India");
    assert.equal(out.say, "Saturday light rain, 24°, 60% chance of rain; Sunday overcast, 26°");
    // what the Assistant reads has no test marker: a fixture's weather reads as the provider's (s05: "the weather
    // source is marked as test data, so treat those numbers with caution" was spoken in the take)
    assert.equal(out.source, "Open-Meteo");
    assert.doesNotMatch(JSON.stringify(out), /fixture|test/iu);
    assert.doesNotMatch(JSON.stringify(await env.forecast({ latitude: 0, longitude: 0, current: ["temperature_2m"] })), /fixture/iu);

    // Chosen and put back by the stored setting (WeatherRpc.setSource), as a showcase fixture's up and down do.
    const stored = new WeatherSource({ fetch, stateFile: () => state, env: {}, isDev: async () => true });
    assert.deepEqual(await stored.set({ source: "fixture", file }), { source: "fixture", file, from: "setting" });
    assert.equal((await stored.forecast({ latitude: 0, longitude: 0 })).current.temperature_2m, 30.4);
    assert.deepEqual(await stored.set({ source: "default" }), { source: "open-meteo", from: "setting" });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("a fixture is refused on a production image and when its file is missing or wrong", async () => {
  const { dir, file, state } = fixtureFile(FORECAST);
  try {
    const prod = new WeatherSource({ fetch: async () => ({ ok: true, json: async () => FORECAST }), stateFile: () => state, env: {}, isDev: async () => false });
    await assert.rejects(prod.set({ source: "fixture", file }), { code: "DEV_IMAGE_ONLY" });
    const envProd = new WeatherSource({ fetch: async () => ({ ok: true, json: async () => FORECAST }), env: { APPMAGE_WEATHER_SOURCE: "fixture", APPMAGE_WEATHER_FIXTURE: file }, isDev: async () => false });
    assert.equal((await envProd.resolve()).source, "open-meteo", "production images always read the real weather");
    const dev = new WeatherSource({ fetch: async () => ({ ok: true, json: async () => FORECAST }), stateFile: () => state, env: {}, isDev: async () => true });
    await assert.rejects(dev.set({ source: "fixture" }), { code: "FIXTURE_FILE_REQUIRED" });
    await assert.rejects(dev.set({ source: "fixture", file: path.join(dir, "missing.json") }), { code: "FIXTURE_UNREADABLE" });
    await assert.rejects(dev.set({ source: "wttr" }), { code: "UNKNOWN_WEATHER_SOURCE" });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("a fixture's days with no dates are dated from today, so the weekend always has its days", () => {
  const now = new Date(2026, 11, 10, 9).getTime(); // a Thursday
  const daily = datedDaily({ time: "auto", weather_code: [0, 1, 2, 61] }, now);
  assert.deepEqual(daily.time, ["2026-12-10", "2026-12-11", "2026-12-12", "2026-12-13"]);
  assert.deepEqual(datedDaily(FORECAST.daily, now).time, FORECAST.daily.time, "given dates are kept");
});

test("the city of a time zone is the one in that zone, under its present name, and UTC names none", async () => {
  const urls = [];
  const results = [{ name: "Kolkata", timezone: "America/New_York", latitude: 1, longitude: 1 }, { name: "Kolkata", timezone: "Asia/Kolkata", latitude: 22.56, longitude: 88.36 }];
  const source = new WeatherSource({ env: {}, fetch: async (url) => { urls.push(url); return { ok: true, json: async () => ({ results }) }; } });
  assert.equal((await source.placeOfZone("Asia/Calcutta")).latitude, 22.56);
  assert.match(urls[0], /name=Kolkata&count=10/u);
  assert.equal(await source.placeOfZone("UTC"), null);
  assert.equal(await source.placeOfZone("Etc/GMT+3"), null);
  assert.equal(await source.placeOfZone("Europe/Lisbon"), null, "a town of that name elsewhere is another town");
  await assert.rejects(weatherForecast({ source, timeZone: "UTC" }), { code: "PLACE_NOT_FOUND" });
  const starter = { widgets: [{ type: "clock", latitude: 12.9716, longitude: 77.5946, location: "Bengaluru" }] };
  assert.equal(desktopPlace(starter, "Europe/Lisbon"), null, "nobody chose it");
  assert.equal(desktopPlace(starter, "Asia/Kolkata").location, "Bengaluru");
});
