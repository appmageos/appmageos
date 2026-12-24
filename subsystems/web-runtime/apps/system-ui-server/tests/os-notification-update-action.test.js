import test from 'node:test';
import assert from 'node:assert/strict';
import OSNotificationService from '../src/server/services/OSNotificationService.js';
import OSUpdateService from '../src/server/services/OSUpdateService.js';

test('update details uses the existing registry and refuses failed launch instead of fabricated success', async () => {
  const updates = Object.create(OSUpdateService.prototype); const calls = [];
  updates.appServer = { getService: async name => {
    assert.equal(name, 'DesktopAppRegistryService');
    return { launchApp: async (...args) => { calls.push(args); return { success: true, windowInstanceId: 'owned-settings', mode: 'component' }; } };
  } };
  const result = await updates.openSettings();
  assert.equal(result.windowInstanceId, 'owned-settings');
  assert.equal(result.phase, 'launch-requested');
  assert.deepEqual(calls, [['org.appmage.Settings', { tab: 'updates' }]]);
  updates.appServer.getService = async () => ({ launchApp: async () => ({ success: false }) });
  await assert.rejects(updates.openSettings(), { code: 'LAUNCH_NOT_CONFIRMED' });
});

test('notification update details delegates to the same owner and propagates its failure', async () => {
  let calls = 0;
  const service = new OSNotificationService(fakeAppServer({ openSettings: async () => { calls++; throw Object.assign(new Error('offline'), { code: 'OWNER_UNAVAILABLE' }); } }), {});
  service.contextManager = { get: () => 'public' };
  const notification = await service.addNotification({ id: 'owned', actions: [{ id: 'details', rpc: 'UpdateRpc.openSettings' }] });
  await assert.rejects(service.invokeAction(notification.id, 'details'), { code: 'OWNER_UNAVAILABLE' });
  assert.equal(calls, 1); assert.equal(service.notifications[0], notification);
});

test('notification actions reject duplicates, false receipts and replacement without dismissing new records', async () => {
  const service = Object.create(OSNotificationService.prototype);
  const record = { id: 'owned', actions: [{ id: 'a', rpc: 'UpdateRpc.openSettings' }] };
  let calls = 0;
  service._callRpc = async () => { calls++; return { ok: false }; };
  service.notifications = [record, { ...record }];
  await assert.rejects(service.invokeAction('owned', 'a'), { code: 'AMBIGUOUS_TARGET' });
  assert.equal(calls, 0);
  service.notifications = [record];
  await assert.rejects(service.invokeAction('owned', 'a'), { code: 'ACTION_FAILED' });
  assert.equal(service.notifications[0], record);
  record.actions.push({ ...record.actions[0] });
  await assert.rejects(service.invokeAction('owned', 'a'), { code: 'AMBIGUOUS_TARGET' });
  record.actions.pop();
  const replacement = { ...record };
  service._callRpc = async () => { service.notifications = [replacement]; return { ok: true }; };
  await assert.rejects(service.invokeAction('owned', 'a'), { code: 'STALE_TARGET' });
  assert.equal(service.notifications[0], replacement);
});

test('notification operation is single-flight and permits owning-service retirement', async () => {
  const service = Object.create(OSNotificationService.prototype);
  const record = { id: 'owned', persistent: true, actions: [{ id: 'a', rpc: 'ChatRpc.markConversationRead' }] };
  service.notifications = [record];
  let resolve;
  service._callRpc = () => new Promise(done => { resolve = done; });
  const pending = service.invokeAction('owned', 'a');
  await assert.rejects(service.invokeAction('owned', 'a'), { code: 'CONTROL_NOT_ACTIONABLE' });
  service.notifications = []; resolve({ ok: true });
  assert.deepEqual(await pending, { ok: true });
  service.notifications = [record];
  service._callRpc = async () => ({ ok: true });
  assert.deepEqual(await service.invokeAction('owned', 'a'), { ok: true });
  assert.equal(service.notifications[0], record);
});

function fakeAppServer(updateService) {
  return {
    getService: async name => {
      if (name === 'OSUpdateService') return updateService;
      if (name === 'DesktopWindowService') return null;
      if (name === 'AudioEngineService') return { playSound: async () => {} };
      throw new Error(`unexpected service: ${name}`);
    },
    io: null
  };
}

test('a notification never downloads or installs an update: its button, also an older one, opens Settings', async () => {
  const calls = [];
  const updateService = new Proxy({}, { get: (_t, name) => name === 'then' ? undefined : async () => { calls.push(name); return { success: true }; } });
  const service = new OSNotificationService(fakeAppServer(updateService), {});
  service.contextManager = { get: () => 'public' };
  for (const rpc of ['UpdateRpc.applyNow', 'UpdateRpc.startUpdate', 'UpdateRpc.openSettings']) {
    const notif = await service.addNotification({ title: 'Update ready', category: 'system-update', actions: [{ id: 'go', label: 'Go', rpc }] });
    await service.invokeAction(notif.id, 'go');
  }
  assert.deepEqual(calls, ['openSettings', 'openSettings', 'openSettings']);
});

test('an RPC not on the allowlist is refused even if it looks like a valid target', async () => {
  const service = new OSNotificationService(fakeAppServer({}), {});
  service.contextManager = { get: () => 'public' };
  const notif = await service.addNotification({
    title: 'x', actions: [{ id: 'a', label: 'A', rpc: 'UpdateRpc.notARealMethod' }]
  });
  await assert.rejects(() => service.invokeAction(notif.id, 'a'), /not allowed/);
});
