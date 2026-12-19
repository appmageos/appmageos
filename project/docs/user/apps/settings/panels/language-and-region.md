---
title: Language & Region Settings
description: Language pack management, locale formatting, and regional settings.
guide: user
version: 0.1.0
last_updated: 2026-12-16
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/settings/docs/panels/language-and-region.md by just agent-catalogue. Edit that source, not this publication input. -->


# Language & Region Settings

Language pack management, locale formatting, and regional settings.



## Open Language Settings

Open **Settings → Language & Region**.

## Controls

- **System Language**: Change primary display language for OS menus, buttons, and built-in apps.
  English, Spanish, Hindi, Tamil and Arabic are available. The desktop and every open app redraw
  in the new language straight away, with no need to log out; Arabic also lays the screen out
  right to left. You can also ask the Assistant, for example "switch the system language to
  Tamil" and later "switch it back to English".
- **Formats**: How dates, times, numbers, currency and measurements are written, separate from
  the language (for example English menus with Indian dates and numbers: 16/12/2026,
  1,23,456.78). Shown as the country with a sample and Change; type a country or a language to
  find formats. Until you pick, it shows a suggestion: your language in the country of the
  system's time zone, or the formats chosen when AppMageOS was installed. Only formats this
  system has are offered. The panel clock, Files and apps you start afterwards use them; you can
  also ask the Assistant, for example "use Indian date format". Saved as `locale.formats`
  (LC_TIME, LC_NUMERIC, LC_MONETARY, LC_MEASUREMENT and LC_PAPER for other programs).

