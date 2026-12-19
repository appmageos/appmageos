import { execFile } from "node:child_process";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { semanticResult } from "./appmage-live-lib.mjs";
import { fixtureFingerprint } from "./fixture-fingerprint.mjs";
const exec = promisify(execFile);
const uid = process.argv[2]; assert.match(uid || "", /^\d+$/);
const initialize = process.argv[3] === "initialize-default";
const testClear = process.argv[3] === "clear-owned";
async function cli(args) {
  try { return JSON.parse((await exec("os-cfg", [...args, "--uid", uid], { timeout: 30000, maxBuffer: 2 * 1024 * 1024 })).stdout); }
  catch (error) { let data; try { data = JSON.parse(error.stdout); } catch {}
    const failed = data?.results?.find(item => !item.ok);
    throw Object.assign(new Error(failed?.error || data?.error || "Notification CLI failed"), { code: failed?.code || data?.code || "CLI_FAILED" }); }
}
const rpc = (method, params = {}) => cli(["rpc", "call", method, "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url")]);
const host = await cli(["ui", "resolve", "--surface", "shell:system_overlay"]);
const command = async (id, value) => semanticResult(await cli(["ui", "semantic", JSON.stringify(host), "command", id, "--value", JSON.stringify(value)]), host, id).data;
const overlay = async () => (await command("app.state.read", { id: "desktop.overlay.state" })).value;
assert.equal((await overlay()).activeComponent, null, "Refuse replacing a user popup");
const original = await rpc("NotificationRpc.getDndState"); assert.equal(typeof original.enabled, "boolean");
const originalNotifications = await rpc("NotificationRpc.list");
if (testClear) assert.equal(originalNotifications.length, 0, "Clear All tests require an empty notification baseline");
assert.equal(originalNotifications.some(item => item.category === "incoming-call"), false, "Refuse DND tests during incoming calls");
let settings = await rpc("OSConfigurationRpc.getSettings", { name: "notifications" });
let initializedDefault = false;
if (!Object.hasOwn(settings, "dndEnabled")) {
  assert.ok(initialize, "Fresh account requires explicit initialize-default mode to persist its unchanged DND baseline");
  const previous = settings;
  await rpc("NotificationRpc.setDndEnabled", original);
  settings = await rpc("OSConfigurationRpc.getSettings", { name: "notifications" });
  const { dndEnabled, ...rest } = settings;
  assert.equal(dndEnabled, original.enabled); assert.equal(fixtureFingerprint(rest), fixtureFingerprint(previous));
  initializedDefault = true;
}
assert.equal(settings.dndEnabled, original.enabled);
const originalSettingsHash = fixtureFingerprint(settings);
const notificationHash = fixtureFingerprint(originalNotifications);
const directory = await mkdtemp("/tmp/appmage-notification-live-");
let owned, dirty = false;
const ownedNotificationIds = [];
try {
  const requestId = `notification-test-${crypto.randomUUID()}`;
  const opened = await rpc("DesktopWindowRpc.openTransientSurface", { requestId, component: "calendar", behavior: { dismissOnFocusLoss: false }, deadlineMs: 30000 });
  assert.equal(opened.success, true);
  owned = { requestId, generation: opened.generation };
  const deadline = Date.now() + 10000;
  let state;
  do {
    state = (await command("app.state.read", { id: "desktop.notifications.state" })).value;
    if (state.active && state.target?.requestId === owned.requestId && state.target.generation === owned.generation) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  assert.equal(state.active, true); assert.deepEqual(state.target, owned);
  const calendarState = (await command("app.state.read", { id: "desktop.calendar.panel.state" })).value;
  assert.equal(calendarState.active, true); assert.equal(calendarState.interactiveDays, false);
  assert.match(calendarState.date, /^\d{4}-\d{2}-\d{2}$/); assert.ok(calendarState.days >= 28 && calendarState.days <= 31);
  const calendarFile = `${directory}/calendar-display.js`;
  await writeFile(calendarFile, `
    const roots = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsSystemOverlay');
    if (roots.length !== 1 || roots[0].activeTransient?.requestId !== ${JSON.stringify(owned.requestId)} || roots[0].activeTransient.generation !== ${owned.generation}) throw new Error('STALE_TARGET');
    const real = roots[0].instances.calendar.calendarPanel;
    if (!real?.container?.isConnected) throw new Error('Calendar panel is not mounted');
    const cells = [...real.container.querySelectorAll('[data-calendar-date]')];
    if (cells.length !== ${calendarState.days} || cells.filter(item => item.classList.contains('today')).length !== 1 || cells.find(item => item.classList.contains('today')).dataset.calendarDate !== ${JSON.stringify(calendarState.date)}) throw new Error('Mounted calendar does not match its semantic state');
    const fixture = Object.create(Object.getPrototypeOf(real));
    fixture.appClient = { tx: { currentLanguage: 'ar-EG' } };
    fixture.systemTimezone = 'UTC'; fixture.active = false;
    fixture.container = document.createElement('section');
    fixture.container.innerHTML = '<h2></h2><div class="os-calendar-month"></div><div class="os-calendar-grid"></div>';
    fixture.updateHeaderTime();
    const day = fixture.container.querySelector('[data-calendar-date].today');
    if (!day || !/^\\d{4}-\\d{2}-\\d{2}$/.test(day.dataset.calendarDate)) throw new Error('Localized date identity is not Gregorian ISO');
    const numericDay = Number(day.dataset.calendarDate.slice(-2));
    if (day.textContent !== new Intl.NumberFormat('ar-EG').format(numericDay)) throw new Error('Arabic day label is incorrect');
    fixture._calendarMarkers = { monthKey: fixture._calendarMonth.monthKey, markers: { [day.dataset.calendarDate]: { count: 2 } } };
    fixture.applyMonthMarkers();
    if (!day.classList.contains('has-events') || day.title !== '2 event(s)') throw new Error('Markers incorrectly parse localized numeral glyphs');
    fixture.applyLocaleSettings({ worldClocks: [null, {}, 'invalid/zone', 'UTC', 'UTC'], timezone: 'invalid/zone' });
    if (JSON.stringify(fixture.worldClocks) !== '["UTC"]' || fixture.systemTimezone !== '') throw new Error('Malformed timezone configuration accepted');
    fixture.container.innerHTML = '<div class="clocks-grid"></div>';
    fixture.t = () => '<img src=x onerror="bad">';
    fixture.rebuildClocksSection();
    if (fixture.container.querySelector('img') || fixture.container.querySelector('span').textContent !== '<img src=x onerror="bad">') throw new Error('Translated clock markup was not escaped');
    fixture.applyLocaleSettings({ worldClocks: {} }); fixture.rebuildClocksSection();
    if (fixture.container.querySelector('.clock-item')) throw new Error('Malformed clock list was not rejected');
    return { mountedGrid: true, localizedRenderer: true, markerIdentity: true, worldClockSafety: true };
  `);
  assert.deepEqual(await cli(["ui", "eval", calendarFile, "--surface", host.controllerInstanceId]), { mountedGrid: true, localizedRenderer: true, markerIdentity: true, worldClockSafety: true });
  await assert.rejects(command("desktop.notifications.dnd.set", { target: { ...owned, generation: owned.generation + 1 }, enabled: !original.enabled }), { code: "STALE_TARGET" });
  dirty = true;
  await command("desktop.notifications.dnd.set", { target: owned, enabled: !original.enabled });
  assert.deepEqual(await rpc("NotificationRpc.getDndState"), { enabled: !original.enabled });
  assert.equal((await rpc("OSConfigurationRpc.getSettings", { name: "notifications" })).dndEnabled, !original.enabled);
  assert.ok(originalNotifications.length < 49, "Refuse fixture creation that could evict user notifications");
  for (const human of [false, true]) {
    const id = `notification-fixture-${crypto.randomUUID()}" data-extra="benign`;
    const actionId = 'owned-action" data-extra="benign';
    const beforeFixture = await rpc("NotificationRpc.list");
    assert.ok(beforeFixture.length < 49, "Refuse fixture creation near live notification capacity");
    assert.equal(beforeFixture.some(item => String(item.id) === id), false);
    ownedNotificationIds.push(id);
    const added = await rpc("NotificationRpc.receiveNotification", { notif: { id, title: "Owned fixture", text: "literal <fixture>", urgency: "low", actions: [{ id: actionId, label: "Owned non-invoked action" }] } });
    assert.equal(added.id, id);
    const appearanceDeadline = Date.now() + 5000;
    let records;
    do {
      records = (await command("app.state.read", { id: "desktop.notifications.state" })).value.notifications;
      if (records.some(item => item.notificationId === id)) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    } while (Date.now() < appearanceDeadline);
    assert.equal(records.filter(item => item.notificationId === id).length, 1);
    if (human) {
      const fixtureFile = `${directory}/dismiss-human.js`;
      await writeFile(fixtureFile, `
        const owners = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsSystemOverlay');
        if (owners.length !== 1 || owners[0].activeTransient?.requestId !== ${JSON.stringify(owned.requestId)} || owners[0].activeTransient.generation !== ${owned.generation}) throw new Error('STALE_TARGET');
        const cards = [...document.querySelectorAll('.notif-card')].filter(item => item.dataset.id === ${JSON.stringify(id)});
        if (cards.length !== 1 || cards[0].hasAttribute('data-extra')) throw new Error('Notification ID attribute is not safely parsed');
        const actions = [...cards[0].querySelectorAll('[data-notification-action]')];
        if (actions.length !== 1 || actions[0].dataset.notificationAction !== ${JSON.stringify(actionId)} || actions[0].hasAttribute('data-extra')) throw new Error('Action ID attribute is not safely parsed');
        const button = cards[0].querySelector('.notif-dismiss');
        if (!button?.isConnected || button.dataset.id !== ${JSON.stringify(id)} || button.hasAttribute('data-extra')) throw new Error('Dismiss target is not safely parsed');
        button.click(); return { dispatched: true };
      `);
      assert.deepEqual(await cli(["ui", "eval", fixtureFile, "--surface", host.controllerInstanceId]), { dispatched: true });
    } else await command("desktop.notifications.dismiss", { target: owned, notificationId: id });
    const dismissalDeadline = Date.now() + 5000;
    while (Date.now() < dismissalDeadline && (await rpc("NotificationRpc.list")).some(item => String(item.id) === id)) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal((await rpc("NotificationRpc.list")).some(item => String(item.id) === id), false);
  }
  if (testClear) {
    for (const human of [false, true]) {
      assert.deepEqual(await rpc("NotificationRpc.list"), [], "Refuse clearing an unrelated notification");
      const id = `notification-clear-fixture-${crypto.randomUUID()}`;
      ownedNotificationIds.push(id);
      await rpc("NotificationRpc.receiveNotification", { notif: { id, title: "Owned clear fixture", text: "Synthetic test only", urgency: "low" } });
      const appearanceDeadline = Date.now() + 5000;
      let visible;
      do { visible = (await command("app.state.read", { id: "desktop.notifications.state" })).value.notifications;
        if (visible.some(item => item.notificationId === id)) break;
        await new Promise(resolve => setTimeout(resolve, 50));
      } while (Date.now() < appearanceDeadline);
      assert.deepEqual(visible.map(item => item.notificationId), [id]);
      if (human) {
        const clearFile = `${directory}/clear-human.js`;
        await writeFile(clearFile, `
          const roots = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsSystemOverlay');
          if (roots.length !== 1 || roots[0].activeTransient?.requestId !== ${JSON.stringify(owned.requestId)} || roots[0].activeTransient.generation !== ${owned.generation}) throw new Error('STALE_TARGET');
          const owner = roots[0].instances.calendar;
          if (owner.notifications.length !== 1 || String(owner.notifications[0].id) !== ${JSON.stringify(id)}) throw new Error('Unowned notification appeared');
          const button = owner.root.querySelector('#clear-all-notif');
          if (!button?.isConnected || button.style.display === 'none') throw new Error('Clear All is not actionable');
          button.click(); return { dispatched: true };
        `);
        assert.deepEqual(await cli(["ui", "eval", clearFile, "--surface", host.controllerInstanceId]), { dispatched: true });
      } else await command("desktop.notifications.clear", { target: owned, notificationIds: [id] });
      const clearedDeadline = Date.now() + 5000;
      while (Date.now() < clearedDeadline && (await rpc("NotificationRpc.list")).some(item => String(item.id) === id)) await new Promise(resolve => setTimeout(resolve, 50));
      assert.equal((await rpc("NotificationRpc.list")).some(item => String(item.id) === id), false);
    }
  }
  const file = `${directory}/human.js`;
  await writeFile(file, `
    const owners = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsSystemOverlay');
    if (owners.length !== 1) throw new Error('AMBIGUOUS_TARGET');
    const current = owners[0].activeTransient;
    if (current?.requestId !== ${JSON.stringify(owned.requestId)} || current?.generation !== ${owned.generation}) throw new Error('STALE_TARGET');
    const button = document.querySelector('#dnd-toggle-btn');
    if (!button?.isConnected || button.getAttribute('aria-pressed') !== ${JSON.stringify(String(!original.enabled))}) throw new Error('DND state not rendered');
    button.click(); return { dispatched: true };
  `);
  assert.deepEqual(await cli(["ui", "eval", file, "--surface", host.controllerInstanceId]), { dispatched: true });
  const humanDeadline = Date.now() + 5000;
  while (Date.now() < humanDeadline && (await rpc("NotificationRpc.getDndState")).enabled !== original.enabled) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal((await rpc("NotificationRpc.getDndState")).enabled, original.enabled);
  assert.equal(fixtureFingerprint(await rpc("OSConfigurationRpc.getSettings", { name: "notifications" })), originalSettingsHash);
} finally {
  try {
    for (const id of ownedNotificationIds) if ((await rpc("NotificationRpc.list")).some(item => String(item.id) === id)) await rpc("NotificationRpc.dismiss", { id });
    if (dirty) await rpc("NotificationRpc.setDndEnabled", original);
  }
  finally {
    try { if (owned) assert.equal((await rpc("DesktopWindowRpc.closeTransientSurface", { ...owned, reason: "owned-notification-test-cleanup" })).success, true); }
    finally { await rm(directory, { recursive: true, force: true }); }
  }
}
assert.equal((await rpc("NotificationRpc.getDndState")).enabled, original.enabled);
assert.equal(fixtureFingerprint(await rpc("OSConfigurationRpc.getSettings", { name: "notifications" })), originalSettingsHash);
assert.equal(fixtureFingerprint(await rpc("NotificationRpc.list")), notificationHash, "Notification inventory changed");
const cleanupDeadline = Date.now() + 5000;
while (Date.now() < cleanupDeadline && (await overlay()).target?.requestId === owned.requestId) await new Promise(resolve => setTimeout(resolve, 50));
assert.notEqual((await overlay()).target?.requestId, owned.requestId);
process.stdout.write(JSON.stringify({ ok: true, target: { surface: host.surface, controllerInstanceId: host.controllerInstanceId, generation: host.generation }, scope: "Calendar mounted current-month grid, Arabic numeral rendering, ISO marker identity and world-clock safety; DND and owned notification dismissal semantic/human bindings, quoted-ID DOM safety, canonical/persisted readback, stale popup rejection, inventory/settings preservation and cleanup", clearOwnedTested: testClear, initializedDefault, restored: true }) + "\n");
