---
title: Weather Source Resolution
description: The single place AppMageOS decides where weather comes from (Open-Meteo by default, a fixed fixture forecast on development images), and why nothing else may name a weather service.
guide: architecture
version: 0.1.0
last_updated: 2026-12-19
maturity: preview
---

# Weather Source Resolution

Every weather reading in the OS goes through one resolver,
`WeatherSource` in
`subsystems/web-runtime/apps/system-ui-server/src/server/helpers/weather-source.js`.
That covers the Assistant's forecast, the desktop's Clock & Weather widget and
installed weather widgets. It follows the same rule as the
[OSPortal URL](osportal-url-resolution.md): one place resolves it, and no other
file hardcodes it.

## Why

Open-Meteo's address used to be written into three files:
`ExtensionDataFeeds.js`, `OsDesktopCanvas.js` and `weather-forecast.js`. A
recorded video take could not be given fixed weather, so the desktop weather
widget and the weekend forecast changed from one take to the next.

## Sources

| Source | What it reads | Where it works |
| --- | --- | --- |
| `open-meteo` (default) | Open-Meteo forecast and place search, no key | Every image |
| `fixture` | A fixed forecast from a JSON file, read on every request | Development images only (`/usr/lib/appmage/development-mode`) |

The fixture file is Open-Meteo-shaped: `place`, `current` and `daily`. With
`"time": "auto"`, or no `time` at all, the days are dated from today, so "the
weekend" always finds its days. The fixture's place answers any place name.
The file format is documented in the head of `weather-source.js`.

## Choosing the source

The first rule that applies decides:

1. `APPMAGE_WEATHER_SOURCE` (with `APPMAGE_WEATHER_FIXTURE` for the file).
2. The person's stored choice, in `weather-source.json` in their config folder.
   It is set with `WeatherRpc.setSource`, for example
   `os-cfg rpc call WeatherRpc.setSource '{"source":"fixture","file":"/path/forecast.json"}' --uid <uid>`.
   `{"source":"default"}` puts it back.
3. `open-meteo`.

A fixture asked for on a production image is not used: Open-Meteo answers,
and `setSource` refuses with `DEV_IMAGE_ONLY`. `WeatherRpc.getSource` reports
the source in use and what chose it.

A recording fixture does this in its two steps:

- **`up`:** read `WeatherRpc.getSource`, write its forecast file, then set
  `fixture`.
- **`down`:** restore the source that was read in `up`.

The widgets refresh on their own interval, so a change shows at their next
refresh.

## Callers

- **Server:** `WeatherRpc.forecast` (the Assistant) uses `weatherForecast({ source })`.
- **Places:** `WeatherRpc.findPlaces({name})` lists the places with a name, and `findPlaces({timeZone})` gives the city a
  time zone is named after, or none. It is the default place of the widget and of the Assistant's forecast.
- **Desktop:** the Clock & Weather widget and `ExtensionDataFeeds` call
  `WeatherRpc.current({latitude, longitude})`. The desktop never fetches a
  weather service directly.
- **Guard:** `system-ui-server/tests/weather-source.test.js` fails when a
  tracked code file other than the resolver names a weather service's host.
