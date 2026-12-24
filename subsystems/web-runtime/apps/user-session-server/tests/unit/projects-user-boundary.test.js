import { describe, expect, test } from 'bun:test';
import os from 'node:os';
import { authenticateGatewayIdentity, authenticateGatewayRequest } from '../../src/session/main.js';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

// Paths from the repository root, wherever the test runs from.
const repo = resolve(import.meta.dir, '../../../../../..');

describe('Projects per-user process boundary', () => {
  test('gateway identity cannot select another UID or home', () => {
    const uid = process.getuid();
    expect(() => authenticateGatewayIdentity({ uid: uid + 1, appId: 'org.appmage.Agent' })).toThrow('Gateway identity does not match runtime owner');
    const identity = authenticateGatewayIdentity({ uid, user: 'different-name', appId: 'org.appmage.Agent' });
    expect(identity.osUser.uid).toBe(uid);
    expect(identity.osUser.home).toBe(os.userInfo().homedir);
  });

  // The session decides by this name who is an administrator and whose password is checked.
  test('a caller cannot name another account', () => {
    const own = os.userInfo().username;
    const uid = process.getuid();
    expect(authenticateGatewayIdentity({ uid, user: 'someone-else', local: true }).osUser.username).toBe(own);
    const headers = { 'x-appmage-uid': String(uid), 'x-appmage-user': 'someone-else' };
    expect(authenticateGatewayRequest(new Request('http://session/rpc', { headers })).osUser.username).toBe(own);
  });

  test('production service and Projects RPC have no caller-selected home/UID path', async () => {
    const unit = await readFile(resolve(repo, 'subsystems/web-runtime/apps/user-session-server/systemd/user-session-server@.service'), 'utf8');
    const rpc = await readFile(resolve(repo, 'subsystems/web-runtime/apps/system-ui-server/src/server/rpc/ProjectsRpc.js'), 'utf8');
    expect(unit).toContain('User=%i');
    expect(unit).toContain('EnvironmentFile=-/run/appmage/user-dirs/%i.env');
    expect(unit).not.toContain('Environment=XDG_DATA_HOME=');
    expect(unit).toContain('Environment=XDG_RUNTIME_DIR=/run/user/%i');
    expect(rpc).not.toMatch(/\b(?:uid|home|dataRoot|runtimeRoot)\s*:\s*z\./u);
  });
});
