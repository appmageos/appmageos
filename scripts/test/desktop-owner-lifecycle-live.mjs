// TASK-518/556: real shared-manager replacement, not a mock component mount.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { semanticResult } from "./appmage-live-lib.mjs";

const uid = process.argv[2]; assert.match(uid || "", /^\d+$/u);
const exec = promisify(execFile), scratch = await mkdtemp("/tmp/appmage-desktop-owner-lifecycle-");
let target, failure, proof, cleanup = false;
async function cli(args) {
  try { return JSON.parse((await exec("os-cfg", [...args, "--uid", uid], { timeout: 60000, maxBuffer: 2 * 1024 * 1024 })).stdout); }
  catch (error) {
    let data; for (const text of [error.stdout, error.stderr]) { try { data = JSON.parse(text); break; } catch {} }
    const step = data?.results?.find(item => item.ok === false);
    throw Object.assign(new Error(step?.error || data?.error || error.stderr || error.message), { code: step?.code || data?.code });
  }
}
const rpc = (method, params = {}) => cli(["rpc", "call", method, "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url")]);
const windows = async () => (await rpc("DesktopWindowRpc.listWindows")).map(win => ({ id: win.id, nativeIncarnation: win.nativeIncarnation, windowInstanceId: win.windowInstanceId })).sort((a,b) => String(a.id).localeCompare(String(b.id)));
async function state() {
  return semanticResult(await cli(["ui", "semantic", JSON.stringify(target), "command", "app.state.read", "--value", JSON.stringify({ id: "desktop.overlay.state" })]), target, "app.state.read").data.value;
}
try {
  target = await cli(["ui", "resolve", "--surface", "shell:system_overlay"]);
  target = Object.fromEntries(["surface", "controllerInstanceId", "generation"].map(key => [key, target[key]]));
  assert.equal((await state()).activeComponent, null, "Do not replace a user's active popup");
  const baselineWindows = await windows();
  const file = `${scratch}/replace.json`;
  await writeFile(file, JSON.stringify({ steps: [{ action: "eval", code: `
    const manager=app.layoutEngine.componentManager;
    const socket=app.socket||app.rpcClient?.socket;
    const observedEvents=['media-state-changed','connectivity-changed','bluetooth-state-changed','SETTINGS_CHANGED','task-progress','notification-received','transient-surface-open','connect'];
    const listenerCount=name=>{
      if(socket?.listeners instanceof Map)return socket.listeners.get(name)?.size||0;
      if(typeof socket?.listeners==='function')return socket.listeners(name).length;
      throw new Error('SOCKET_OBSERVATION_UNAVAILABLE');
    };
    const countListeners=()=>Object.fromEntries(observedEvents.map(name=>[name,listenerCount(name)]));
    const roots=()=>Object.values(manager.componentInstances).filter(c=>c.constructor.name==='OsSystemOverlay');
    const required=['quick','launcher','calendar','cloudsync','systemmonitor','agent','tasks'];
    const observe=root=>Object.fromEntries(required.map(key=>{
      const child=root.instances[key];
      if(!child?._componentCapabilityReady||child.applicationContract===root.applicationContract||child.config.applicationContract)throw new Error('INVALID_OWNER:'+key);
      return [key,child._componentCapabilityInstanceId];
    }));
    if(roots().length!==1)throw new Error('AMBIGUOUS_TARGET');
    const old=roots()[0]; await old.initPromise; await old._avatarInitPromise;
    if(old.activeOverlay||old.activeTransient)throw new Error('USER_POPUP_ACTIVE');
    const before=observe(old), oldId=old._componentCapabilityInstanceId;
    const listenerCountsBefore=countListeners();
    const children=required.map(key=>old.instances[key].applicationContract), avatar=old.avatarLayer;
    const replacementStarted=performance.now();
    await manager.handleReloadManagedComponent({name:'OsSystemOverlay'});
    if(roots().length!==1||roots()[0]===old||!old._componentDisposed)throw new Error('REPLACEMENT_FAILED');
    const current=roots()[0]; await current.initPromise; await current._avatarInitPromise;
    const after=observe(current), warmOwnerMountMs=performance.now()-replacementStarted;
    const listenerCountsAfter=countListeners();
    if(JSON.stringify(listenerCountsBefore)!==JSON.stringify(listenerCountsAfter))throw new Error('SOCKET_LISTENER_LEAK:'+JSON.stringify({before:listenerCountsBefore,after:listenerCountsAfter}));
    if(current._componentCapabilityInstanceId===oldId||children.some(contract=>!contract.destroyed)||old._overlayListenerCleanups.length||old._overlayTimers.size||old._overlayFrames.size||old._overlaySocket||avatar&&!avatar._disposed)throw new Error('OLD_OWNER_LEAK');
    if(required.some(key=>before[key]===after[key]))throw new Error('CHILD_SCOPE_REUSED');
    let staleCode=null;
    try{await window.__appmageUiController.executeSemantic({kind:'command',id:'desktop.overlay.dismiss',componentInstanceId:oldId,value:{requestId:'retired-test',generation:1}});}catch(error){staleCode=error.code;}
    if(staleCode!=='COMMAND_NOT_FOUND')throw new Error('RETIRED_SCOPE_RETARGETED:'+staleCode);
    if(current.activeOverlay||current.activeTransient||!current._root?.isConnected)throw new Error('NEW_OWNER_NOT_IDLE_AND_MOUNTED');
    return {before,after,warmOwnerMountMs,listenerCountsBefore,listenerCountsAfter,oldComponentInstanceId:oldId,newComponentInstanceId:current._componentCapabilityInstanceId,staleCode,retiredChildren:children.length,oldAvatarDisposed:!avatar||avatar._disposed,mounted:true};
  ` }] }));
  const result = await cli(["ui", "batch", file, "--surface", target.controllerInstanceId]);
  assert.equal(result.ok, true); assert.equal(result.generation, target.generation); assert.equal(result.results[0].ok, true);
  proof = result.results[0].value;
  const current = await cli(["ui", "resolve", "--surface", "shell:system_overlay"]);
  assert.equal(current.controllerInstanceId, target.controllerInstanceId); assert.equal(current.generation, target.generation);
  assert.equal((await state()).activeComponent, null);
  assert.deepEqual(await windows(), baselineWindows, "Do not change unrelated native windows");
  const panelTarget = await cli(["ui", "resolve", "--surface", "shell:panel"]);
  await writeFile(file, JSON.stringify({ steps: [{ action: "eval", code: `
    const manager=app.layoutEngine.componentManager;
    const panels=Object.values(manager.componentInstances).filter(c=>c.constructor.name==='OsDesktopPanel');
    if(panels.length!==1)throw new Error('AMBIGUOUS_TARGET');
    const panel=panels[0], placements=[...panel.applets.keys()], childCount=panel._ownedChildren?.size||0;
    const Clock=await manager.loadComponent('ClockApplet');
    const child=new Clock({appClient:app,panel,panelContext:panel.panelContext});
    const host=document.createElement('div');host.hidden=true;panel.element.append(host);
    let before,after,scheduled,mountMs;const mountStarted=performance.now();
    try {
      await panel.initializeChild(child);
      host.append(await child.render());
      // The OS-authenticated shell need not use framework USER_LOGGED_IN.
      // This stateless clock's actual managed initialization has settled here.
      if(child._componentDisposed||!child.element.isConnected||!panel._ownedChildren.has(child))throw new Error('CLOCK_NOT_MANAGED');
      before=child.element.textContent;child.update('clock');after=child.element.textContent;
      scheduled=Boolean(child._clockTimeout||child.clockInterval);mountMs=performance.now()-mountStarted;
      if(!before||!after||!scheduled)throw new Error('CLOCK_NOT_RENDERING_OR_SCHEDULED');
    } finally {await panel.releaseChild(child);host.remove();}
    if(!child._componentDisposed||child._clockTimeout||child.clockInterval||panel._ownedChildren?.has(child))throw new Error('CLOCK_LIFECYCLE_LEAK');
    if((panel._ownedChildren?.size||0)!==childCount||JSON.stringify(placements)!==JSON.stringify([...panel.applets.keys()]))throw new Error('USER_PLACEMENTS_CHANGED');
    return {actualComponent:child.constructor.name,mountMs,rendered:Boolean(before&&after),scheduled,disposed:true,timersCleared:true,placementsPreserved:true};
  ` }] }));
  const clock = await cli(["ui", "batch", file, "--surface", panelTarget.controllerInstanceId]);
  assert.equal(clock.ok, true); assert.equal(clock.generation, panelTarget.generation); assert.equal(clock.results[0].ok, true);
  const samePanel = await cli(["ui", "resolve", "--surface", "shell:panel"]);
  assert.equal(samePanel.controllerInstanceId, panelTarget.controllerInstanceId); assert.equal(samePanel.generation, panelTarget.generation);
  proof.clockApplet = {exactTarget: {controllerInstanceId:panelTarget.controllerInstanceId,generation:panelTarget.generation}, ...clock.results[0].value};
  assert.deepEqual(await windows(), baselineWindows);
} catch (error) { failure = error; }
finally { try { await rm(scratch, { recursive: true, force: true }); cleanup = true; } catch (error) { failure ||= error; } }
process.stdout.write(`${JSON.stringify({ passed: !failure, failure: failure?.message || null, exactTarget: target, proof, cleanup,
  scope: "Replace one idle real overlay through ComponentManager; retire owned child contracts/listeners/avatar and prove old-scope refusal. Mount/update/release one actual ClockApplet child and prove timer/placement cleanup. Preserve native windows and exact controller generations; no persisted preferences, accounts, jobs or power changes." })}\n`);
process.exitCode = failure ? 1 : 0;
