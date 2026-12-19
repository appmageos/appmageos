// Widgets that declare live data ("channels") get it from the desktop: the weather value's shape,
// and only frames that declared the channel receive it.
import test from "node:test";
import assert from "node:assert/strict";

globalThis.window ||= globalThis;
window.Logger ||= class { warn() {} info() {} };
const { ExtensionDataFeeds, weatherFromOpenMeteo, weatherCondition } = await import("../src/client/components/extensions/ExtensionDataFeeds.js");

const forecast = { current: { temperature_2m: 27.6, apparent_temperature: 29.1, relative_humidity_2m: 61, weather_code: 2, wind_speed_10m: 9.4, is_day: 1 },
  daily: { temperature_2m_max: [31.2], temperature_2m_min: [19.8] } };

test("the weather channel's value: rounded, with today's high and low and the condition in words", () => {
  const value = weatherFromOpenMeteo(forecast, "Bengaluru", Date.UTC(2026, 11, 6));
  assert.deepEqual(value, { location: "Bengaluru", temperature: 28, apparent: 29, high: 31, low: 20, humidity: 61, wind: 9, code: 2,
    condition: "Partly cloudy", isDay: true, updatedAt: "2026-12-06T00:00:00.000Z" });
  assert.equal(weatherCondition(95), "Thunderstorm");
  assert.equal(weatherFromOpenMeteo({}, "x"), null);
});

test("only a frame that declared weather is sent it, once read (cached for the next)", async () => {
  const reads = [];
  const feeds = new ExtensionDataFeeds({ place: () => ({ latitude: 1, longitude: 2, location: "Here" }), read: async (where) => { reads.push(where); return { ok: true, ...forecast }; } });
  const sent = (list) => ({ isConnected: true, contentWindow: { postMessage: (message, origin) => list.push({ message, origin }) } });
  const a = [], b = [];
  feeds.attach("w1", sent(a), ["weather"]);
  feeds.attach("w2", sent(b), []);
  await feeds.refresh();
  clearInterval(feeds.timer);
  assert.ok(a.length >= 1);
  assert.equal(a[0].message.appmage, "data");
  assert.equal(a[0].message.channel, "weather");
  assert.equal(a[0].message.data.high, 31);
  assert.equal(b.length, 0);
  assert.deepEqual(reads, [{ latitude: 1, longitude: 2 }], "one read, through the OS weather source (WeatherRpc.current)");
});
