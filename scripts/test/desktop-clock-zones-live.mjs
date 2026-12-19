import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
const exec = promisify(execFile), uid = process.argv[2]; assert.match(uid || "", /^\d+$/u);
async function cli(args) { return JSON.parse((await exec("os-cfg", [...args, "--uid", uid], { timeout: 30000, maxBuffer: 1024 * 1024 })).stdout); }
const target = await cli(["ui", "resolve", "--surface", "desktop"]); assert.equal(target.readinessPhase, "ready");
const directory = await mkdtemp("/tmp/appmage-clock-zone-test-");
let result;
try {
  const file = `${directory}/step.js`;
  await writeFile(file, `
    const entries = [...app.layoutEngine.componentManager.managedComponents.values()].filter(record => record.instance?.constructor?.name === 'OsDesktopCanvas');
    if (entries.length !== 1) throw new Error('AMBIGUOUS_TARGET');
    const raw = entries[0].instance;
    // Isolated child owner inherits production methods, not user layout; never registers or saves a widget.
    const owner = Object.create(raw), widget = {id:'owned-zone',type:'world',zones:['Not/A_Timezone'],opacity:.9};
    owner.layout = {widgets:[widget,{id:'owned-after',type:'timer'}]}; owner.element = document.createElement('div');
    owner.element.style.display = 'none'; document.body.appendChild(owner.element);
    try {
    owner.element.innerHTML = '<section data-widget-id="owned-zone"><div class="widget-body"></div></section><section data-widget-id="owned-after"><div class="widget-body"></div></section>';
    let later=0,saves=0,mutations=0;
    owner.renderTimerWidget = () => {later++;}; owner.saveLayout = () => {saves++;}; owner.commitWidgetPresentation = () => {mutations++;};
    const before = JSON.stringify(widget);
    owner.refreshWidgets(owner.element);
    const body = owner.element.querySelector('[data-widget-id="owned-zone"] .widget-body');
    const invalid = body.textContent === 'INVALID_TIME_ZONE' && later === 1 && JSON.stringify(widget) === before;
    widget.zones = ['UTC']; owner.refreshWidgets(owner.element);
    const corrected = body.querySelectorAll('.world-row').length === 1 && !body.textContent.includes('INVALID_TIME_ZONE') && later === 2;
    const original = JSON.stringify(widget);
    owner.showWidgetConfiguration(widget);
    const dialog = owner.element.querySelector('.widget-config-composer'), form = dialog.querySelector('form');
    form.querySelector('[name="zones"]').value = 'Not/A_Timezone'; form.querySelector('[name="opacity"]').value = '.5';
    form.querySelector('button[type="submit"]').click();
    const error = form.querySelector('[data-clock-zone-error]');
    const refused = owner.element.contains(dialog) && error?.textContent === 'INVALID_TIME_ZONE' && error?.getAttribute('role') === 'alert' && JSON.stringify(widget) === original && saves === 0 && mutations === 0;
    return {invalid,corrected,refused,saves,mutations,scope:'production renderer/form in isolated real WebKit owner; no persisted or marketplace widget mutation'};
    } finally { owner.element.remove(); }
  `);
  result = await cli(["ui", "eval", file, "--surface", target.controllerInstanceId]);
  assert.equal(result.invalid, true); assert.equal(result.corrected, true); assert.equal(result.refused, true);
  assert.equal(result.saves, 0); assert.equal(result.mutations, 0);
  const after = await cli(["ui", "resolve", "--surface", "desktop"]);
  assert.equal(after.controllerInstanceId, target.controllerInstanceId); assert.equal(after.generation, target.generation);
} finally { await rm(directory, { recursive: true, force: true }); }
process.stdout.write(`${JSON.stringify({ok:true,target:{controllerInstanceId:target.controllerInstanceId,generation:target.generation},result,cleanup:{noUserStateMutation:true,scratchRemoved:true}},null,2)}\n`);
