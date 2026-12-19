import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const repositoryRoot = path.join(import.meta.dirname, "../../../../..");
const canonicalPath = path.join(repositoryRoot, "mkosi.extra/usr/share/appmage/web-runtime/runtime/src/appmage-dbus-daemon.py");
const compatibilityPath = path.join(repositoryRoot, "mkosi.extra/usr/local/bin/appmage-dbus-daemon.py");
const sessionUnitPath = path.join(repositoryRoot, "subsystems/web-runtime/apps/user-session-server/systemd/appmage-session-services.service");
const activationPath = path.join(repositoryRoot, "subsystems/web-runtime/apps/user-session-server/systemd/org.freedesktop.secrets.service");

test("the canonical user D-Bus daemon owns Secret Service alongside notifications and tray", () => {
  const source = fs.readFileSync(canonicalPath, "utf8");
  assert.match(source, /BusName\('org\.freedesktop\.secrets'/);
  assert.match(source, /org\.freedesktop\.Secret\.Service/);
  assert.doesNotMatch(source, /org\.freedesktop\.Secrets/);
  assert.match(source, /class SecretsService/);
  assert.match(source, /class SecretsCollection/);
  assert.match(source, /class SecretsItem/);
});

test("legacy daemon path delegates to the canonical implementation and sync deploys it", () => {
  const compatibility = fs.readFileSync(compatibilityPath, "utf8");
  const sync = fs.readFileSync(path.join(repositoryRoot, "scripts/sync-all.sh"), "utf8");
  assert.match(compatibility, /runpy\.run_path/);
  assert.match(compatibility, /web-runtime\/runtime\/src\/appmage-dbus-daemon\.py/);
  assert.doesNotMatch(compatibility, /class NotificationService/);
  assert.match(sync, /mkosi\.extra\/usr\/share\/appmage\/web-runtime\/runtime\/src\/appmage-dbus-daemon\.py[^\n]*\/usr\/local\/bin\/appmage-dbus-daemon\.py/);
});

test("Secret Service is D-Bus activatable through one systemd-owned session daemon", () => {
  const unit = fs.readFileSync(sessionUnitPath, "utf8");
  const activation = fs.readFileSync(activationPath, "utf8");
  const wayfire = fs.readFileSync(path.join(repositoryRoot, "mkosi.extra/etc/skel/.config/wayfire.ini"), "utf8");
  const installer = fs.readFileSync(path.join(repositoryRoot, "scripts/install-user-session-server.sh"), "utf8");
  assert.match(unit, /ExecStart=\/usr\/local\/bin\/appmage-dbus-daemon\.py/);
  assert.match(activation, /Name=org\.freedesktop\.secrets/);
  assert.match(activation, /SystemdService=appmage-session-services\.service/);
  assert.match(wayfire, /dbus_daemon = systemctl --user start appmage-session-services\.service/);
  assert.doesNotMatch(wayfire, /dbus_daemon = python3/);
  assert.match(installer, /org\.freedesktop\.secrets\.service/);
});

test("Secret Service initialization cannot create a continuously repeating idle sync", () => {
  const source = fs.readFileSync(canonicalPath, "utf8");
  assert.doesNotMatch(source, /GLib\.idle_add\(sync_secrets\)/);
  assert.match(source, /^\s*sync_secrets\(\)\s*$/m);
  assert.match(source, /GLib\.timeout_add_seconds\(3, sync_secrets\)/);
});

// Behaviour is covered end to end by tests/test_tray_sni_compliance.py (tray-sni-compliance.test.js).
test("status notifier updates are coalesced and unchanged snapshots stay silent", () => {
  const source = fs.readFileSync(canonicalPath, "utf8");
  assert.match(source, /self\._publish_source = GLib\.timeout_add\(delay_ms, self\._publish_now\)/);
  assert.match(source, /if published == self\._last_published_items:\s*\n\s*return False/);
  assert.match(source, /post_to_unix_socket\("\/api\/tray"/);
  // No polling: liveness comes from NameOwnerChanged.
  assert.doesNotMatch(source, /timeout_add_seconds\(5, self\.sync_items\)/);
  assert.match(source, /watch_name_owner\(bus_name/);
});

// Keyring spec §7 (project/docs/architecture/design/subsystems/web-runtime/apps/keyring-ui-app.md).
function secretSection() {
  const source = fs.readFileSync(canonicalPath, "utf8");
  return source.slice(source.indexOf("# Global states for Keyring Secret Service"), source.indexOf("if __name__ == '__main__':"));
}

test("§7.2: OpenSession supports plain and DH and refuses other algorithms with NotSupported", () => {
  const section = secretSection();
  assert.match(section, /SUPPORTED_ALGORITHMS = \(ALGORITHM_PLAIN, ALGORITHM_DH\)/);
  assert.match(section, /ALGORITHM_DH = "dh-ietf1024-sha256-aes128-cbc-pkcs7"/);
  assert.match(section, /if algorithm not in SUPPORTED_ALGORITHMS:\s*\n\s*raise secret_error\('org\.freedesktop\.DBus\.Error\.NotSupported'/);
  // The daemon never decodes a secret itself: KeyringService decrypts with the session's transfer key.
  assert.doesNotMatch(section, /bytes\(secret\[2\]\)\.decode/);
  assert.match(section, /"transfer": transfer/);
  // Session ids are never reused and a session belongs to the connection that opened it.
  assert.match(section, /_session_counter = itertools\.count\(1\)/);
  assert.doesNotMatch(section, /len\(sessions_map\) \+ 1/);
  assert.match(section, /session is None or session\.owner != sender/);
  assert.match(section, /org\.freedesktop\.Secret\.Error\.NoSession/);
});

test("§7.3: the default collection is also exported at /aliases/default with a Collections property", () => {
  const section = secretSection();
  assert.match(section, /path=f"\{SECRETS_ROOT\}\/aliases\/\{alias\}"/);
  assert.match(section, /res\.get\("aliases"\)/);
  assert.match(section, /property_name == 'Collections'/);
  assert.doesNotMatch(section, /if name == "default":\s*\n\s*return dbus\.ObjectPath\("\/org\/freedesktop\/secrets\/collection\/default"\)/);
});

test("§7.5: Unlock of a locked keyring and CreateCollection return a Prompt instead of blocking", () => {
  const section = secretSection();
  assert.match(section, /class SecretsPrompt\(dbus\.service\.Object\)/);
  assert.match(section, /@dbus\.service\.signal\('org\.freedesktop\.Secret\.Prompt', signature='bv'\)/);
  assert.match(section, /"prompt": False/);
  assert.match(section, /threading\.Thread\(target=self\._run/);
  assert.match(section, /prompt = SecretsPrompt\(self\.bus_conn, sender, work, on_done=sync_secrets\)\s*\n\s*return \(dbus\.ObjectPath\('\/'\), dbus\.ObjectPath\(prompt\.path\)\)/);
});

test("§7.7: the daemon logs to its journal, never a shared /tmp file, and never logs item paths", () => {
  const source = fs.readFileSync(canonicalPath, "utf8");
  assert.doesNotMatch(source, /\/tmp\/appmage-dbus-daemon\.log/);
  const section = secretSection();
  assert.doesNotMatch(section, /Registered item: /);
  assert.doesNotMatch(section, /Unregistered item: /);
  assert.doesNotMatch(section, /secret_log\([^)]*(label|secret_val|attributes|key_b64)/);
  // get_caller_info used a method SessionBus does not have and always failed.
  assert.doesNotMatch(section, /bus_conn\.get_unix_process_id/);
  assert.match(section, /GetConnectionUnixProcessID/);
});
