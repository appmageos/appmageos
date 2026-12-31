// Virtual machines and Android reach this computer only when an administrator allows it (firewall-and-supernet-routing-
// policy.md, "Guests of this computer"). Our earlier default allowed it, and a stored policy keeps only what a person
// chose. Where that default was in use, an administrator is told once, with a button that opens the place in Settings.
import { languageOf, translator } from "./LegacyApplets.js";

export const STATE_GROUP = "guest-access-notice";
export const NOTICE_TITLE = "Virtual machines and Android are now kept apart";
export const NOTICE_TEXT = "They still have the internet, but no longer reach services on this computer. If one of them needs that, allow it in Settings, Firewall.";
export const NOTICE_BUTTON = "Open Firewall";

/** Returns true when the notice was shown. Nothing is remembered when it could not be, so the next session tries again. */
export async function tellGuestAccess({ user, config, administrator, policy, notify }) {
  if ((await config.getSettingsStrict(STATE_GROUP, user)).told) return false;
  if (!(await administrator()) || (await policy())?.hostAccessReset !== true) return false;
  const t = await translator(languageOf(await config.getSettingsStrict("locale", user).catch(() => null)));
  await notify({
    title: t(NOTICE_TITLE),
    text: t(NOTICE_TEXT),
    appName: "System",
    appId: "org.appmage.Settings",
    category: "system",
    actions: [{ id: "open-firewall", label: t(NOTICE_BUTTON), rpc: "FirewallRpc.openSettings" }],
  });
  await config.updateSettingsStrict(STATE_GROUP, (settings) => ({ ...settings, told: true }), user);
  return true;
}
