import assert from "node:assert/strict";

// Test-only fixture lifecycle. Use one native close authority, then observe both
// namespaces; never schedule a second competing window-close path.
export async function closeOwnedAppFixture({appId,windowInstanceId,listWindows,surfaces,rpc,
  timeoutMs=10000,now=Date.now,sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))}) {
  assert.ok(typeof appId === "string" && typeof windowInstanceId === "string" && windowInstanceId.length);
  const native=rows=>rows.filter(row=>(row.appId === appId || row.nativeAppId === appId) && row.windowInstanceId === windowInstanceId);
  const ui=rows=>rows.filter(row=>row.appId === appId && row.windowInstanceId === windowInstanceId);
  const windows=native(await listWindows());
  assert.ok(windows.length <= 1,"AMBIGUOUS_TARGET: owned native fixture");
  if(windows[0]) await rpc("DesktopWindowRpc.performAction",{id:windows[0].id,action:"close"});
  const deadline=now()+timeoutMs;
  for(;;) {
    if(!native(await listWindows()).length && !ui(await surfaces()).length) return;
    if(now() >= deadline) throw new Error("Owned app fixture did not disappear from native and UI namespaces");
    await sleep(100);
  }
}
