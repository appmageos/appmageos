---
title: Translation Management & Internationalization
trigger: ["manage translations", "scan translations", "add translation tokens", "sync i18n", "lint i18n", "check translations", "fix translations", "translation coverage"]
manual_name: translation-management
---

# Translation Management & Internationalization

How AppMageOS keeps every user-visible string translated in all supported
languages (`en`, `es`, `ar` (RTL), `ta`, `hi`), and how to keep it that way.

**The invariant:** `just check-i18n` passes. The system-ui-server test suite
runs the same check (`tests/i18n-coverage.test.js`), so a change that breaks
it fails tests, not users.

This workflow was rewritten on 2026-11-30, after an audit found 441 strings
used in code that no dictionary contained. The old key scanner only read
`system-ui-server`, not the app packages, and only recognised a few `t()`
receivers. Every check still passed, because they only compared the other
dictionaries against `en.json`, and `en.json` was itself incomplete.

## How translation works

- **Dictionaries:** `subsystems/web-runtime/apps/system-ui-server/src/client/i18n/<lang>.json`,
  one shared set for every first-party app. The key is the English text.
- **In code:** `this.t("Text")` (or the surface's own `t`: `shell.t`,
  `host.t`, `localeService.t`). Placeholders are `{name}` or `{{name}}`, and
  the translation must keep the same placeholders.
- **In markup:** `data-i18n`, `data-i18n-title`, `data-i18n-placeholder` and
  `data-i18n-aria-label` carry the key. `TranslationManager` translates them
  at startup, on a language change, and on every newly rendered subtree.
- **Not translated:** user content. Mark it with `data-i18n-skip` (editors,
  terminals, `pre` and `code` are skipped already). Raw `title` or text is
  adopted as a key only when it already is one. `scripts/check-written-words.mjs`
  fails on a name, title or file name shown without the mark.
- **Missing key at runtime:** `t()` shows the English key and logs
  `translation.missing` once per key.
- **Pseudo-locale (developers only):** `en-XA` shows every translated string
  as `⟦ … ⟧`, and `ar-XB` does the same in RTL. It is never offered to users
  and never saved. Text without brackets did not go through translation.

## Commands

```bash
just check-i18n                                   # the gate: run before every commit touching UI text
node scripts/i18n-tool.js --lint                  # list hardcoded text/physical CSS, per file
just i18n-live-scan <instance> <surface> [uid]    # untranslated text on one live surface (pseudo-locale)
just i18n-live-scan <instance> --all-apps [uid]   # open each first-party app in turn, scan it, close it
just check-syntax                                 # syntax/scope check (also run by just sync)
```

`just check-i18n` fails when:

1. the five dictionaries do not have exactly the same keys;
2. a key used in client code (any app package, any `t()` receiver,
   `data-i18n*`, `.desktop` names) is missing or empty in any dictionary;
3. a translation drops or renames a placeholder;
4. a non-English value is just the English text. Brand names, shortcuts,
   units and words spelled the same in a language (Spanish "Color") are
   listed in `i18n/same-as-english.json`. Add to it only what is genuinely
   language-neutral;
5. a translation is half English ("Crear the account"): an English word is left
   inside it. What stays English on purpose (names, commands, units, folder
   names, and Spanish words spelled as in English) is listed in
   `i18n/words-kept-in-english.json`: `words` everywhere, `phrases` only
   together ("Client ID"), `texts` only in that one text. Add a word there only
   when a person reading that language would write it in English too;
6. one thing has two words. `i18n/glossary.json` gives the word for each term
   that had several ("app" is always செயலி in Tamil), and the words not to use.
   Labels that differ only in capitals or closing dots ("Attach Files",
   "Attach files…") have one translation. A text that differs on purpose is
   listed there with its reason;
7. a translation holds a letter of another script (a Bengali letter in Hindi);
8. any file has a hardcoded-text or physical-CSS finding. The lint baseline
   (`scripts/i18n-lint-baseline.json`) has been empty since 2026-11-30 and
   `--update-baseline` refuses to raise it.

9. a `data-i18n*` attribute puts a value beside fixed words
   (`data-i18n="${count} Drives"`): no dictionary can have such a key. Use
   `t("{count} drives", { count })` and `data-i18n-skip`.

Text that reaches `t()` through a variable is found when it is written as
`label:`, `desc:` or `help:`, in a map called `…LABELS`, or as the
`static label` of a search source on the server. Write such text that way. The static check
cannot see any other text passed through variables or built on the server. The live scan covers that:
it renders the en-XA pseudo-locale, where every translated string is
bracketed, and lists what is not, plus every key `t()` was asked for that no
dictionary has.

## Steps: adding or changing UI text

1. Write the text through `this.t("…")` or a `data-i18n*` attribute, never
   bare in markup. Build whole sentences with placeholders
   (`t("Downloading {kind} model", { kind })`), not by joining fragments:
   word order differs between languages.
2. Add the key to all five dictionaries in the same change, with real
   translations. `en.json` maps the key to itself. Keep the placeholders.
   Use the words of `i18n/glossary.json`, and look up where a short label is
   used before translating it: "Hold" in a phone call is not "hold in the hand".
   A term that gets a second word needs a glossary entry.
3. Run `just check-i18n`. Fix everything it reports; do not edit the baseline
   or an allowlist to silence a real string.
4. Reach the translator only through `this.t()` (components), or
   `globalThis.translationManager?.t(key) ?? key` in a plain class or module
   (name a local helper `tr`; the scanner reads `t(` and `tr(` calls,
   including both branches of `t(cond ? "A" : "B")`). A key is the text the
   runtime sees: `t("Use \"Extract Here\"")` is the key `Use "Extract Here"`,
   so write dictionary keys without the source escapes.
5. For a visible change, check it live: `just sync -a`, then
   `just i18n-live-scan <instance> --all-apps` (or one `<surface>`), and switch
   to `ar` once to check the RTL layout. Open apps one at a time: many open
   windows can exhaust a dev VM's memory.

## Reading a live scan

Not everything it lists is a bug. Leave alone: user data (file, contact,
station and process names), dates and weekdays formatted by `Intl` (correct in
real languages, never bracketed), third-party content (the remote App Center
catalog, the embedded Univer office editor), and a `⟧` split by inline markup
such as `<kbd>`. Fix: anything that is our UI text, and every entry under
`missingKeys`.

## Stop conditions

- `just check-i18n` fails: the change is not done. Do not commit around it.
- A translation you cannot produce with confidence (legal text, a term with
  no established equivalent): mark it in the change description for review.
  Never fill a dictionary with the English text to make the check pass.
- The live scan lists text that is not in the code at all (it comes from the
  server or a native process): translate it at its source, not in the page.
