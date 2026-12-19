// Installed live qualification for Calendar. Invoked by `just test-calendar-live <instance> <uid>`, never inline JS.
// Safe by construction: everything happens inside one local "Contract Fixture <run id>" calendar that this script creates and
// deletes by exact id. No remote calendar is written, no attendee is invited or notified, no remote RSVP is sent, and remote
// synchronization is only exercised when no remote calendar is connected. View, date and display preferences are restored.
// Window is owned by explicit UUID and closed cleanly via DesktopWindowRpc.performAction with dual-surface disappearance verification.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { semanticResult } from "./appmage-live-lib.mjs";

export const APP_ID = "org.appmage.Calendar";

/** Recover only the uniquely named, newly created local fixture if UI receipt polling failed. */
export function ownedCalendarFromListing(calendars, name, baselineIds, requireFound = false) {
  if (!Array.isArray(calendars) || !Array.isArray(baselineIds) || typeof name !== "string" || !name) throw new Error("UNREADABLE_CALENDAR_OWNERSHIP");
  const matches = calendars.filter(item => item?.name === name && !baselineIds.includes(item.id));
  if (matches.length > 1) throw new Error("AMBIGUOUS_OWNED_CALENDAR");
  if (requireFound && matches.length === 0) throw new Error("OWNED_CALENDAR_CREATION_UNSETTLED");
  if (matches[0] && (matches[0].providerType !== "local" || typeof matches[0].id !== "string" || !matches[0].id)) throw new Error("FOREIGN_CALENDAR");
  return matches[0] || null;
}

/** Pure preflight check: ensure the user does not have an active Calendar window or controller */
export function startPreflight({ windows, controllers }) {
  const problems = [];
  if (!Array.isArray(windows)) problems.push("UNREADABLE_WINDOWS");
  else {
    const active = windows.filter((w) => w.appId === APP_ID || w.nativeAppId === APP_ID);
    if (active.length > 0) {
      problems.push(`CALENDAR_OPEN: active native user Calendar window present (${active.map((w) => w.id || w.windowInstanceId).join(", ")})`);
    }
  }

  if (!Array.isArray(controllers)) problems.push("UNREADABLE_CONTROLLERS");
  else {
    const activeControllers = controllers.filter((s) => s.appId === APP_ID);
    if (activeControllers.length > 0) {
      problems.push(`CALENDAR_CONTROLLER_CONNECTED: active Calendar UI controller surface present (${activeControllers.map((c) => c.controllerInstanceId || c.windowInstanceId).join(", ")})`);
    }
  }

  return { safe: problems.length === 0, problems };
}

/** Closes all owned windows and verifies BOTH native windows and UI controller surfaces are gone */
export async function cleanupSession({ owned, listWindows, surfaces, rpc, recoveryFile, calendarId, timeout = 10000, interval = 100 }) {
  // If calendar fixture was created but not removed, clean it up via RPC
  if (calendarId && rpc) {
    await rpc("CalendarRpc.deleteCalendar", { calendarId });
    assert.equal((await rpc("CalendarRpc.listCalendars", {})).some(item => item.id === calendarId), false, "owned calendar deletion must be independently confirmed");
  }

  if (Array.isArray(owned) && owned.length > 0 && listWindows && rpc) {
    const nativeWindows = await listWindows();
    const matching = (nativeWindows || []).filter(
      (w) => (w.appId === APP_ID || w.nativeAppId === APP_ID) && owned.includes(w.windowInstanceId)
    );
    for (const win of matching) {
      if (win.id) {
        assert.ok(win.nativeIncarnation, "TARGET_NOT_READY: native Calendar incarnation missing");
        await rpc("DesktopWindowRpc.performAction", { id: win.id, expectedIncarnation: win.nativeIncarnation, action: "close" });
      }
    }

    // Wait until both native windows and controllers disappear
    const deadline = Date.now() + timeout;
    for (;;) {
      const currentWindows = await listWindows();
      const stillPresentWindows = (currentWindows || []).filter(
        (w) => (w.appId === APP_ID || w.nativeAppId === APP_ID) && owned.includes(w.windowInstanceId)
      );
      const currentSurfaces = await surfaces();
      const stillPresentSurfaces = (currentSurfaces || []).filter(
        (s) => s.appId === APP_ID && owned.includes(s.windowInstanceId)
      );

      if (stillPresentWindows.length === 0 && stillPresentSurfaces.length === 0) {
        break;
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `Timed out waiting for owned Calendar teardown: ${stillPresentWindows.length} native window(s) and ${stillPresentSurfaces.length} controller surface(s) remained after ${timeout}ms`
        );
      }
      await new Promise((resolve) => setTimeout(resolve, interval));
    }
  }

  if (recoveryFile) {
    await rm(recoveryFile, { force: true });
  }
}

export async function restorePreferences(initial, command, state) {
  if (!initial) return;
  await command("calendar.settings.set", { view: initial.view, firstDayOfWeek: initial.firstDayOfWeek, use24h: initial.use24h });
  await command("calendar.date.set", { date: initial.date });
  await command("calendar.view.set", { view: initial.view });
  const restored = await state();
  assert.deepEqual([restored.view, restored.date, restored.firstDayOfWeek, restored.use24h],
    [initial.view, initial.date, initial.firstDayOfWeek, initial.use24h], "view and preferences restored exactly");
}

async function main() {
  const exec = promisify(execFile);
  const uid = process.argv[2];
  if (!/^\d+$/.test(uid || "")) throw new Error("Explicit session UID required");
  const mode = process.argv[3] || "full";
  assert.ok(["full", "failure-restoration", "local-rsvp", "local-forms"].includes(mode), "Unknown Calendar test mode");

  async function cli(args) {
    try {
      const { stdout } = await exec("os-cfg", [...args, "--uid", uid], { timeout: 40000, maxBuffer: 1024 * 1024 });
      return JSON.parse(stdout);
    } catch (cause) {
      let result;
      try { result = JSON.parse(cause.stdout); } catch {}
      const step = result?.results?.find((item) => item.ok === false);
      const error = new Error(step?.error || cause.stderr || "os-cfg operation failed");
      error.code = step?.code || result?.code;
      throw error;
    }
  }

  const rpc = (method, params = {}) =>
    cli(["rpc", "call", method, "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url")]);

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const listWindows = () => rpc("DesktopWindowRpc.listWindows");
  const surfaces = () => cli(["ui", "surfaces"]);

  const run = `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "appmage-calendar-live-"));

  const recoveryFile = `/var/tmp/appmage-calendar-live-recovery-${run}-${randomUUID().slice(0, 8)}.json`;
  const recoveryData = { run, calendarId: null, eventIds: [] };
  const saveRecovery = () => writeFile(recoveryFile, JSON.stringify(recoveryData, null, 2), { mode: 0o600 });
  await saveRecovery();

  const owned = [];
  let target = null;
  const outcomes = [];
  let calendarId = null;
  let initial = null;
  let restore;
  let expectedFailure = false;
  let restoredAfterFailure = false;

  async function diagnostic(code) {
    const file = path.join(tempDir, "fixture.js");
    await writeFile(file, `if (window.__appmageUiController?.instanceId !== ${JSON.stringify(target.controllerInstanceId)} || window.__appmageUiController?.generation !== ${target.generation}) throw new Error('STALE_TARGET');\n${code}`);
    const result = await cli(["ui", "eval", file, "--surface", target.controllerInstanceId]);
    if (!result?.results) return result;
    assert.equal(result.ok, true);
    assert.equal(result.generation, target.generation);
    assert.equal(result.results?.[0]?.ok, true);
    return result.results[0].value;
  }
  async function waitFor(check, label) {
    const end = Date.now() + 8000;
    for (;;) {
      const value = await check();
      if (value) return value;
      assert.ok(Date.now() < end, `Timed out: ${label}`);
      await sleep(100);
    }
  }
  const click = selector => diagnostic(`const nodes = [...document.querySelectorAll(${JSON.stringify(selector)})].filter(n => n.isConnected && n.getClientRects().length);
    if (nodes.length !== 1 || nodes[0].disabled) throw new Error('CONTROL_NOT_ACTIONABLE');
    nodes[0].click(); return { dispatched: true };`);
  const mounted = selector => waitFor(() => diagnostic(`return [...document.querySelectorAll(${JSON.stringify(selector)})].filter(n => n.isConnected && n.getClientRects().length).length === 1;`), `mounted ${selector}`);
  const fill = fields => diagnostic(`for (const [selector, value] of Object.entries(${JSON.stringify(fields)})) {
    const nodes = [...document.querySelectorAll(selector)].filter(n => n.isConnected && n.getClientRects().length);
    if (nodes.length !== 1 || nodes[0].disabled) throw new Error('CONTROL_NOT_ACTIONABLE');
    nodes[0].value = value; nodes[0].dispatchEvent(new Event('input', { bubbles: true })); nodes[0].dispatchEvent(new Event('change', { bubbles: true }));
  } return { filled: true };`);

  try {
    // 1. Preflight check: verify native window list and UI surface list
    const preflight = startPreflight({
      windows: await listWindows(),
      controllers: await surfaces()
    });
    if (!preflight.safe) {
      throw new Error(`Preflight blocked: ${preflight.problems.join("; ")}`);
    }

    // 2. Track explicit UUID window instance ID before launch (guarantees cleanup even on timeout)
    const instance = `calendar-test-${randomUUID()}`;
    owned.push(instance);

    // 3. Launch owned fresh window with startupIntent: "new" and explicit windowInstanceId
    await rpc("DesktopAppRegistryRpc.launchApp", {
      id: APP_ID,
      startupIntent: "new",
      windowInstanceId: instance
    });

    // 4. Resolve exact target with ambiguity rejection and readinessPhase: "ready"
    const readyDeadline = Date.now() + 25000;
    while (Date.now() < readyDeadline && !target) {
      const matches = (await surfaces()).filter(
        (item) => item.appId === APP_ID && item.windowInstanceId === instance
      );
      assert.ok(
        matches.length <= 1,
        `AMBIGUOUS_TARGET: multiple surfaces matched owned windowInstanceId ${instance}`
      );
      if (matches[0]?.readinessPhase === "ready" && matches[0]?.controllerInstanceId) {
        target = Object.fromEntries(
          [
            "appId",
            "surfaceKind",
            "windowInstanceId",
            "controllerInstanceId",
            "generation",
            "surface"
          ].map((key) => [key, matches[0][key]])
        );
        break;
      }
      await sleep(100);
    }

    assert.ok(
      target,
      `Owned Calendar window (${instance}) must become operationally ready with readinessPhase 'ready'`
    );

    async function command(id, value = {}) {
      let response;
      try {
        response = await cli([
          "ui",
          "semantic",
          JSON.stringify(target),
          "command",
          id,
          "--value",
          JSON.stringify(value)
        ]);
      } catch (error) {
        error.message = `${id}: ${error.message}`;
        throw error;
      }
      const unwrapped = semanticResult(response, target, id);
      outcomes.push({ id, verified: unwrapped.verification });
      return unwrapped.data;
    }

    async function rejects(id, value, codes) {
      try {
        await command(id, value);
      } catch (error) {
        assert.match(`${error.code} ${error.message}`, codes, `${id} rejection`);
        return;
      }
      assert.fail(`${id} should have been rejected`);
    }

    const read = async (id, input = {}) => (await command("app.state.read", { id, input })).value;
    const state = () => read("calendar.state");
    restore = () => restorePreferences(initial, command, state);

    for (let attempt = 0; attempt < 40 && !(await state()).ready; attempt++) {
      await sleep(250);
    }
    initial = await state();
    assert.equal(initial.ready, true, "Calendar must finish its first load");
    recoveryData.preferences = { view: initial.view, date: initial.date, firstDayOfWeek: initial.firstDayOfWeek, use24h: initial.use24h };
    await saveRecovery();
    assert.ok(!JSON.stringify(initial).includes("Contract Fixture"), "state never carries event titles");
    if (mode === "failure-restoration") {
      const changedView = initial.view === "week" ? "month" : "week";
      await command("calendar.settings.set", { view: changedView, firstDayOfWeek: initial.firstDayOfWeek === 0 ? 1 : 0, use24h: !initial.use24h });
      await command("calendar.date.set", { date: "2031-03-14" });
      assert.notEqual((await state()).view, initial.view);
      throw Object.assign(new Error("Owned failure-restoration sentinel"), { code: "EXPECTED_FIXTURE_FAILURE" });
    }

    // 5. Human DOM button clicks parity on exact controller
    const weekClicked = await diagnostic(`
      const btn = document.querySelector('.view-switch-btn[data-view="week"]');
      if (!btn) throw new Error('Missing week view button in live DOM');
      btn.click();
      return true;
    `);
    assert.equal(weekClicked, true, "Human week view button must be clickable");
    assert.equal((await state()).view, "week");

    const monthClicked = await diagnostic(`
      const btn = document.querySelector('.view-switch-btn[data-view="month"]');
      if (!btn) throw new Error('Missing month view button in live DOM');
      btn.click();
      return true;
    `);
    assert.equal(monthClicked, true, "Human month view button must be clickable");
    assert.equal((await state()).view, "month");

    // 6. Create owned fixture calendar
    let createdCal;
    if (mode === "local-forms") {
      const baseline = (await rpc("CalendarRpc.listCalendars")).map(item => item.id).sort();
      recoveryData.calendarBaselineIds = baseline;
      await click("#btn-add-calendar"); await mounted("#add-calendar-form");
      await click("#btn-cancel-add-cal");
      assert.deepEqual((await rpc("CalendarRpc.listCalendars")).map(item => item.id).sort(), baseline, "cancel creates no calendar");
      await click("#btn-add-calendar"); await mounted("#add-calendar-form");
      await fill({ "#input-cal-name": `Contract Fixture ${run}` });
      await click('.add-calendar-modal-backdrop [data-color="#10b981"]');
      recoveryData.calendarName = `Contract Fixture ${run}`; await saveRecovery();
      recoveryData.calendarSubmitted = true; await saveRecovery();
      await click("#btn-submit-add-cal");
      const calendar = await waitFor(async () => {
        return ownedCalendarFromListing(await rpc("CalendarRpc.listCalendars"), recoveryData.calendarName, baseline);
      }, "human-created calendar persistence");
      createdCal = { calendarId: calendar.id };
      assert.equal(calendar.color, "#10b981");
      await waitFor(() => diagnostic("return !document.querySelector('.add-calendar-modal-backdrop');"), "calendar form closed after save");
    } else createdCal = await command("calendar.calendar.create", {
      name: `Contract Fixture ${run}`,
      color: "#6366f1"
    });
    calendarId = createdCal.calendarId;
    recoveryData.calendarId = calendarId;
    await saveRecovery();

    assert.equal(
      (await rpc("CalendarRpc.getCalendar", { calendarId })).providerType,
      "local",
      "owning RPC agrees the fixture calendar is local"
    );
    assert.ok((await state()).calendars.find((item) => item.id === calendarId));

    if (mode === "local-forms") {
      const range = { start: "2031-03-01T00:00:00.000Z", end: "2031-05-01T00:00:00.000Z", calendarIds: [calendarId] };
      const ownedEvents = () => rpc("CalendarRpc.getOccurrences", range);
      const openEditor = async () => { await click("#btn-sidebar-new-event"); await mounted("#event-editor-form"); };
      await openEditor();
      await fill({ "#event-title": `Cancelled fixture ${run}`, "#event-calendar": calendarId });
      await click("#btn-editor-cancel");
      assert.deepEqual(await ownedEvents(), [], "cancel creates no event");
      await openEditor();
      await fill({ "#event-title": `Fixture form ${run}`, "#event-calendar": calendarId });
      await click("#event-allday");
      await fill({ "#event-start-date": "2031-03-14", "#event-end-date": "2031-03-13", "#event-location": "Owned <Room> & Café", "#event-desc": "Literal <note> & Unicode ✓", "#event-reminder": "15" });
      await click("#btn-editor-save");
      await waitFor(() => diagnostic("const node = document.querySelector('#event-save-error'); return Boolean(node && node.getClientRects().length && node.textContent.trim());"), "range validation remains in the form");
      assert.deepEqual(await ownedEvents(), [], "invalid range writes no event");
      await fill({ "#event-end-date": "2031-03-15" });
      await click("#btn-editor-save");
      const event = await waitFor(async () => { const rows = await ownedEvents(); assert.ok(rows.length <= 1, "form must not create duplicate events"); return rows[0]; }, "human-created event persistence");
      recoveryData.eventIds.push(event.id); await saveRecovery();
      const readEvent = () => rpc("CalendarRpc.getEvent", { eventId: event.id });
      assert.deepEqual([event.allDay, event.startDate, event.endDate, event.location, event.description],
        [true, "2031-03-14", "2031-03-15", "Owned <Room> & Café", "Literal <note> & Unicode ✓"]);
      assert.equal(event.reminders[0]?.minutesBefore, 15);
      await waitFor(() => diagnostic("return !document.querySelector('.event-editor-modal-backdrop');"), "event form closed after save");
      // Creation and selecting a calendar for display are separate existing UI
      // operations. Use its actual sidebar checkbox rather than assuming that a
      // newly created calendar joined the current visible selection.
      const visibility = `.calendar-visibility-checkbox[data-cal-id=${JSON.stringify(calendarId)}]`;
      await mounted(visibility);
      if (!await diagnostic(`return document.querySelector(${JSON.stringify(visibility)})?.checked === true;`)) await click(visibility);
      await waitFor(async () => (await state()).calendars.some(item => item.id === calendarId && item.visible)
        && await diagnostic(`return document.querySelector(${JSON.stringify(visibility)})?.checked === true;`), "own calendar selected for display");
      await command("calendar.date.set", { date: "2031-03-14" }); await command("calendar.view.set", { view: "agenda" });
      const card = `.agenda-event-card[data-event-id=${JSON.stringify(event.id)}]`;
      await mounted(card); await click(card); await mounted("#btn-detail-edit"); await click("#btn-detail-edit"); await mounted("#event-editor-form");
      await fill({ "#event-title": `Cancelled edit ${run}` }); await click("#btn-editor-cancel");
      assert.equal((await readEvent()).title, event.title, "edit cancel preserves stored title");
      await click(card); await mounted("#btn-detail-edit"); await click("#btn-detail-edit"); await mounted("#event-editor-form");
      await fill({ "#event-title": `Fixture edited ${run}`, "#event-desc": "Edited literal <content> ✓", "#event-repeat": "weekly" });
      await click("#btn-editor-save");
      const edited = await waitFor(async () => { const stored = await readEvent(); return stored.title === `Fixture edited ${run}` ? stored : null; }, "same event updated through editor form");
      assert.equal(edited.calendarId, calendarId);
      assert.equal(edited.description, "Edited literal <content> ✓");
      assert.ok(edited.recurrence?.rrule?.some(rule => /FREQ=WEEKLY/u.test(rule)));
      assert.equal(edited.isRecurringMaster, true, "Repeat saved its rule but the owning storage must also index this event as a recurring master");
      await waitFor(() => diagnostic("return !document.querySelector('.event-editor-modal-backdrop');"), "edit form closed after save");
      const recurring = await waitFor(async () => (await ownedEvents()).find(item => item.masterEventId === event.id && item.isOccurrence), "weekly occurrence expands independently");
      const recurringCard = `.agenda-event-card[data-event-id=${JSON.stringify(recurring.occurrenceId)}]`;
      await mounted(recurringCard); await click(recurringCard); await mounted("#btn-detail-edit"); await click("#btn-detail-edit"); await mounted(".recurring-scope-dialog-backdrop");
      const choices = await diagnostic("return [...document.querySelectorAll('.recurring-scope-dialog-backdrop input[name=recurring_scope]')].map(n => n.value).sort();");
      assert.deepEqual(choices, ["event", "following", "series"]);
      await click("#btn-cancel-scope");
      assert.deepEqual(await readEvent(), edited, "scope cancel preserves exact stored series");
      outcomes.push({ id: "local-mounted-forms", calendarCreateCancel: true, eventCreateCancel: true, invalidRange: true,
        sameEventEdit: true, literalFields: true, allDay: true, reminder: true, weeklyExpansion: true, recurrenceScopeCancel: true });
    } else if (mode === "local-rsvp") {
      // Existing RPC and existing mounted Agenda handler, not a new command.
      // A non-self guest makes the RSVP controls visible, without impersonating
      // any real attendee or claiming delivery of a provider reply.
      const fixture = await rpc("CalendarRpc.createEvent", { calendarId, title: `Fixture local response ${run}`,
        startAtUtc: "2031-03-14T09:00:00.000Z", endAtUtc: "2031-03-14T09:30:00.000Z", availability: "busy",
        attendees: [{ email: "guest@fixture.invalid", responseStatus: "needs_action" }], reminders: [], notifyAttendees: "none" });
      recoveryData.eventIds.push(fixture.id); await saveRecovery();
      assert.equal(fixture.calendarId, calendarId);
      const range = { start: "2031-03-14T00:00:00.000Z", end: "2031-03-15T00:00:00.000Z", calendarIds: [calendarId] };
      for (const response of ["accepted", "tentative", "declined"]) {
        // Reconfirm local ownership before every mutation, including readback
        // from the owning Calendar RPC rather than trusting the returned receipt.
        assert.equal((await rpc("CalendarRpc.getCalendar", { calendarId })).providerType, "local");
        assert.equal((await rpc("CalendarRpc.getEvent", { eventId: fixture.id })).calendarId, calendarId);
        const receipt = await rpc("CalendarRpc.respondToEvent", { eventId: fixture.id, response });
        assert.equal(receipt.id, fixture.id);
        assert.equal((await rpc("CalendarRpc.getEvent", { eventId: fixture.id })).userResponse, response);
        assert.equal((await rpc("CalendarRpc.getFreeBusy", range)).busy.length, response === "declined" ? 0 : 1,
          "independent free/busy computation follows stored participation");
      }
      await assert.rejects(rpc("CalendarRpc.respondToEvent", { eventId: fixture.id, response: "not-a-response" }),
        error => /RPC parameters are invalid/u.test(error.message), "refusal must be the actual public schema-validation error, not a transport error");
      assert.equal((await rpc("CalendarRpc.getEvent", { eventId: fixture.id })).userResponse, "declined", "schema refusal does not change participation");
      await assert.rejects(rpc("CalendarRpc.respondToEvent", { eventId: `missing-fixture-${run}`, response: "accepted" }),
        error => /event not found|TARGET_NOT_FOUND/iu.test(error.message), "missing event must be a domain refusal, not a transport failure");
      await command("calendar.visibility.set", { calendarId, visible: true });
      await command("calendar.date.set", { date: "2031-03-14" });
      await command("calendar.view.set", { view: "agenda" });
      const selector = `.rsvp-btn[data-event-id=${JSON.stringify(fixture.id)}][data-action="rsvp-accepted"]`;
      const mountedBy = Date.now() + 8000;
      let mounted = false;
      while (Date.now() < mountedBy) {
        mounted = await diagnostic(`return [...document.querySelectorAll(${JSON.stringify(selector)})].filter(n => n.isConnected && n.getClientRects().length).length === 1;`);
        if (mounted) break;
        await sleep(100);
      }
      assert.equal(mounted, true, "exact owned event's Agenda RSVP must mount");
      await diagnostic(`const nodes = [...document.querySelectorAll(${JSON.stringify(selector)})].filter(n => n.isConnected && n.getClientRects().length);
        if (nodes.length !== 1 || nodes[0].disabled) throw new Error('CONTROL_NOT_ACTIONABLE');
        nodes[0].click(); return { dispatched: true };`);
      const respondedBy = Date.now() + 8000;
      let observed = false;
      while (Date.now() < respondedBy) {
        observed = (await rpc("CalendarRpc.getEvent", { eventId: fixture.id })).userResponse === "accepted"
          && await diagnostic(`return document.querySelector(${JSON.stringify(selector)})?.classList.contains('active') === true;`);
        if (observed) break;
        await sleep(100);
      }
      assert.equal(observed, true, "mounted handler updates persistence and rendered active response");
      assert.equal((await rpc("CalendarRpc.getFreeBusy", range)).busy.length, 1);
      const exported = await rpc("CalendarRpc.exportIcs", { eventId: fixture.id });
      assert.ok(exported.includes(`SUMMARY:Fixture local response ${run}`));
      assert.ok(exported.includes("guest@fixture.invalid"), "event export retains the unrelated non-self guest");
      outcomes.push({ id: "local-invitation-response", responses: ["accepted", "tentative", "declined"], stored: true, freeBusy: true,
        mountedAccept: true, invalidRefused: true, missingRefused: true, remoteDeliveryClaimed: false });
    } else {
    // Calendar visibility is a view preference, not implied by creation.
    await command("calendar.visibility.set", { calendarId, visible: true });
    await command("calendar.date.set", { date: "2031-03-14" });
    assert.equal((await state()).date, "2031-03-14");

    await command("calendar.view.set", { view: "week" });

    // 7. Event creation and verification
    const standup = (
      await command("calendar.event.create", {
        calendarId,
        title: `Fixture standup ${run}`,
        start: "2031-03-14T09:00:00.000Z",
        end: "2031-03-14T09:30:00.000Z",
        location: "Room Fixture",
        description: "synthetic description",
        recurrence: "weekly",
        reminderMinutes: 5
      })
    ).eventId;
    recoveryData.eventIds.push(standup);
    await saveRecovery();

    const holiday = (
      await command("calendar.event.create", {
        calendarId,
        title: `Fixture all-day ${run}`,
        allDay: true,
        start: "2031-03-15",
        end: "2031-03-15"
      })
    ).eventId;
    recoveryData.eventIds.push(holiday);
    await saveRecovery();

    const stored = await rpc("CalendarRpc.getEvent", { eventId: standup });
    assert.equal(stored.title, `Fixture standup ${run}`, "owning RPC agrees");
    assert.equal(stored.calendarId, calendarId);

    const detail = await command("calendar.event.read", { eventId: standup });
    assert.equal(detail.location, "Room Fixture");

    await command("calendar.event.update", {
      eventId: standup,
      title: `Fixture standup moved ${run}`,
      start: "2031-03-14T10:00:00.000Z",
      end: "2031-03-14T10:30:00.000Z",
      scope: "series"
    });
    assert.equal((await rpc("CalendarRpc.getEvent", { eventId: standup })).title, `Fixture standup moved ${run}`);

    // Negative validation
    await rejects("calendar.event.update", { eventId: "no-such-event", title: "x" }, /TARGET_NOT_FOUND/u);
    await rejects("calendar.event.create", { calendarId, title: "bad", start: "2031-03-14T10:00:00Z", end: "2031-03-14T09:00:00Z" }, /INVALID_COMMAND_INPUT/u);

    // Occurrences readback
    const listed = await read("calendar.occurrences", {});
    assert.ok(
      listed.rows.some((row) => row.eventId === standup || row.eventId === holiday),
      "fixture events appear in the visible range"
    );

    // Search
    await command("calendar.search.set", { query: `Fixture standup moved ${run}` });
    assert.ok((await state()).search.resultCount >= 1);
    await command("calendar.search.set", { query: "" });

    // Select
    await command("calendar.event.select", { eventId: standup });

    // Visibility toggle
    await command("calendar.visibility.set", { calendarId, visible: false });
    assert.equal((await state()).calendars.find((item) => item.id === calendarId).visible, false);
    await command("calendar.visibility.set", { calendarId, visible: true });

    // Navigation
    await command("calendar.navigate", { direction: "next" });
    await command("calendar.navigate", { direction: "today" });

    // ICS round trip inside fixture calendar
    const ics = `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//fixture//EN\r\nBEGIN:VEVENT\r\nUID:fixture-${run}@example.invalid\r\nDTSTAMP:20310101T000000Z\r\nDTSTART:20310320T090000Z\r\nDTEND:20310320T100000Z\r\nSUMMARY:Fixture imported ${run}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`;
    const imported = await command("calendar.ics.import", { icsContent: ics, calendarId });
    assert.equal(imported.count, 1);

    const exported = await command("calendar.ics.export", { calendarId });
    assert.ok(exported.content.includes(`Fixture imported ${run}`), "export contains the imported event");

    // Display preferences: change and verify
    await command("calendar.settings.set", {
      firstDayOfWeek: initial.firstDayOfWeek === 0 ? 1 : 0,
      use24h: !initial.use24h
    });
    const changed = await state();
    assert.equal(changed.use24h, !initial.use24h);
    await rejects("calendar.settings.set", { firstDayOfWeek: 5 }, /INVALID_COMMAND_INPUT/u);

    // Remote writes need an explicit acknowledgement
    const remote = (await state()).calendars.find((item) => item.remote && item.writable);
    if (remote) {
      await rejects(
        "calendar.event.create",
        { calendarId: remote.id, title: "must not be created", start: "2031-03-14T09:00:00Z", end: "2031-03-14T10:00:00Z" },
        /CONTROL_NOT_ACTIONABLE/u
      );
    }
    if (!(await state()).calendars.some((item) => item.remote)) {
      await command("calendar.sync.now");
    } else {
      outcomes.push({ id: "calendar.sync.now", skipped: "remote calendars connected: no synchronization against real accounts" });
    }

    // Delete single event and verify authoritative readback
    await command("calendar.event.delete", { eventId: holiday });
    assert.equal(await rpc("CalendarRpc.getEvent", { eventId: holiday }), null, "successful authoritative read proves deleted event is gone");

    // Events readback
    const events = await command("app.events.read", {});
    assert.ok(events.events.some((event) => event.stateId === "calendar.state"));

    // Stale target rejection test
    await assert.rejects(
      cli([
        "ui",
        "semantic",
        JSON.stringify({ ...target, generation: target.generation + 999 }),
        "command",
        "calendar.view.set",
        "--value",
        JSON.stringify({ view: "month" })
      ]),
      (error) => /generation changed/i.test(error.message || "") || /generation changed/i.test(error.stderr || "")
    );

    }
    // Clean up fixture calendar in-contract
    if (calendarId) {
      await command("calendar.calendar.delete", { calendarId });
      assert.equal(
        (await rpc("CalendarRpc.listCalendars", {})).some((item) => item.id === calendarId),
        false,
        "fixture calendar removed via in-contract command"
      );
      calendarId = null;
      recoveryData.calendarId = null;
      recoveryData.calendarSubmitted = false;
      await saveRecovery();
    }

  } catch (error) {
    if (mode === "failure-restoration" && error.code === "EXPECTED_FIXTURE_FAILURE") expectedFailure = true;
    else throw error;
  } finally {
    // Restoration also runs after a failed assertion, not only on success.
    // Keep the recovery record if restoration fails; never erase its identity.
    let restoreError;
    try { await restore?.(); restoredAfterFailure = Boolean(initial); } catch (error) { restoreError = error; }
    let ownershipError;
    if (!calendarId && recoveryData.calendarName) {
      try {
        const recovered = ownedCalendarFromListing(await rpc("CalendarRpc.listCalendars"), recoveryData.calendarName, recoveryData.calendarBaselineIds, recoveryData.calendarSubmitted === true);
        calendarId = recovered?.id || null;
      } catch (error) { ownershipError = error; }
    }
    // 8. Guaranteed dual-surface cleanup and timeout assertion
    await cleanupSession({ owned, listWindows, surfaces, rpc, recoveryFile: restoreError || ownershipError ? null : recoveryFile, calendarId });
    if (restoreError || ownershipError) throw Object.assign(restoreError || ownershipError, { recoveryFile });
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }

  if (mode === "failure-restoration") {
    assert.equal(expectedFailure, true);
    assert.equal(restoredAfterFailure, true);
    process.stdout.write(`${JSON.stringify({ ok: true, mode, expectedFailure: true, preferencesRestored: true, exactTarget: target, cleanup: true, qualification: null })}\n`);
    return;
  }

  // Emitted strictly after cleanup confirmation
  process.stdout.write(
    `${JSON.stringify({
      ok: true,
      app: "calendar",
      mode,
      target,
      ...(mode === "local-rsvp" ? { localResponse: outcomes.find(item => item.id === "local-invitation-response") } : {}),
      qualification: outcomes.some(item => item.skipped || item.blocked) ? null : {
        cleanup: true,
        exactTarget: true,
        gates: ["semantic", "human-binding", "verification", "negative", "lifecycle", "cleanup"],
        jobs: mode === "local-forms" ? ["create-calendar", "create-event", "update-event", "delete-calendar"] : mode === "local-rsvp" ? ["create-calendar", "delete-calendar", "local-invitation-response"] : [
          "create-calendar",
          "delete-calendar",
          "set-date",
          "create-event",
          "delete-event",
          "read-event",
          "select-event",
          "update-event",
          "export-ics",
          "import-ics",
          "navigate",
          "search-events",
          "set-settings",
          "sync-now",
          "set-view",
          "set-visibility"
        ]
      },
      ownedWindowInstanceId: owned[0] || null,
      commandsTested: outcomes.length,
      ...(mode === "local-forms" ? { forms: outcomes.find(item => item.id === "local-mounted-forms") } : {}),
      verifiedCommands: outcomes.filter((o) => o.verified?.passed).length,
      scope: mode === "local-forms" ? "Owned local Add Calendar and event create/edit/cancel, range refusal, saved fields, weekly expansion and scope cancellation only; no provider, conferencing or positive recurring-scope mutation claim" : mode === "local-rsvp" ? "Owned local participation RPC/Agenda/readback/free-busy proof only; no remote invitation, delivery or self-attendee export claim" : "owned fresh Calendar window qualification, explicit UUID and startupIntent new, native window and UI preflight, exact controller targeting with ambiguity rejection and readinessPhase ready, human button click parity, in-contract local calendar fixture isolation, ICS round-trip, settings restoration, and verified dual-surface teardown"
    })}\n`
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((err) => {
    process.stderr.write(`calendar-live-contract failed: ${err.stack || err.message}\n`);
    process.exit(1);
  });
}
