// The rows of Settings › AppMage Account, AI Agent and Launcher & Apps were dark grey with dark text in the light look: their
// background named a colour that no theme has, so the dark stand-in written behind it was used always.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const assets = new URL("../../system-ui-server/src/client/assets/", import.meta.url);

test("the background of a collapsible row is a colour of the theme, with no fixed dark one", async () => {
  const [styles, themes] = await Promise.all(["styles.css", "themes.css"].map((name) => readFile(new URL(name, assets), "utf8")));
  for (const selector of [".settings-accordion-group", ".settings-accordion-body"]) {
    const rule = styles.split(`\n${selector} {`)[1].split("}")[0];
    const background = /background:([^;]+);/u.exec(rule)[1];
    assert.doesNotMatch(background, /rgba?\(|#[0-9a-f]{3}|scrim|shadow/iu, selector);
    for (const [, name] of background.matchAll(/var\((--[\w-]+)/gu)) assert.ok(themes.includes(`${name}:`), `${selector}: no theme has ${name}`);
  }
});
