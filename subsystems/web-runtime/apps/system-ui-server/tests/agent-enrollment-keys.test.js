// Every key OSSupernet.attachWithEnrollment writes into the agent config must be on the session
// agent's remote-agent-enroll allowlist, or every join fails with "unsupported privileged
// operation" (2026-12-07: supernetManagementUrl was added on one side only).
import { test, expect } from 'bun:test';
import { readFile } from 'node:fs/promises';

const root = new URL('../../../../../', import.meta.url);

test('agent config keys are allowed by the session agent, and nothing else is written', async () => {
  const { agentConfigFor } = await import('../src/server/services/OSSupernet.js');
  const rs = await readFile(new URL('subsystems/web-runtime/session-agent/src/main.rs', root), 'utf8');
  // What attachWithEnrollment sends: agentConfigFor(...) plus the account's name.
  const config = { ...agentConfigFor({ machineId: 'm', subscriptionId: 's', agentManagerUrl: 'https://a.test',
    supernet: { enabled: true, managementUrl: 'https://vpn.test', setupKey: 'k' } }, 'https://p.test'), accountName: null };
  const keys = Object.keys(config);
  const fn = rs.match(/fn valid_agent_enrollment[\s\S]*?let allowed = \[([\s\S]*?)\];/)[1];
  const allowed = [...fn.matchAll(/"([A-Za-z]+)"/g)].map((m) => m[1]);
  expect(keys.filter((k) => !allowed.includes(k))).toEqual([]);
  expect(allowed.filter((k) => !keys.includes(k))).toEqual([]);
  expect(keys.some((k) => /supernet/i.test(k))).toBe(false);
});
