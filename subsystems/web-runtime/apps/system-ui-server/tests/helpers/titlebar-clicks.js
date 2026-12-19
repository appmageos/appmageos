// Clicks every item of an app's declared title bar through the app's own
// titlebarCommand, the path a person's click takes (TitlebarSlots computes the same payload with
// titlebarPayload), and records which command ran with which input. The command's executor is
// replaced by a recorder, but the contract still checks the id exists and the input matches the
// command's own schema, so a bar item can never drive a command it does not have or send input the
// command would refuse. Also checks the spec the way the shell does (unknown command, slot limits).
import { AppTitlebar, titlebarClicks } from "../../src/client/components/app-shell/TitlebarSlots.js";

/** Validates the app's titlebarSpec() as the shell would, without a DOM. */
export function checkTitlebarSpec(app, spec = app.titlebarSpec()) {
  const probe = Object.create(AppTitlebar.prototype);
  Object.assign(probe, { host: app, items: new Map(), order: [] });
  return probe.normalize(spec);
}

/**
 * Runs each click and returns [{ item, command, payload, ran }] where `ran` is the [id, input] the
 * contract executed. `query` is the sample text typed into a search.
 */
export async function clickEveryTitlebarItem(app, { spec = app.titlebarSpec(), query = "probe" } = {}) {
  checkTitlebarSpec(app, spec);
  const contract = app.applicationContract;
  const ran = [];
  const saved = new Map();
  for (const [id, definition] of contract.commands) {
    saved.set(id, definition);
    contract.commands.set(id, { ...definition, enabled: () => true, verify: undefined, execute: async (input) => { ran.push([id, input]); return { ok: true }; } });
  }
  const out = [];
  try {
    for (const click of titlebarClicks(spec, { query })) {
      if (!click.command) { out.push({ ...click, ran: null }); continue; }
      const before = ran.length;
      await app.titlebarCommand(click.command, click.payload);
      out.push({ ...click, ran: ran.length > before ? ran[ran.length - 1] : null, count: ran.length - before });
    }
  } finally {
    for (const [id, definition] of saved) contract.commands.set(id, definition);
  }
  return out;
}
