import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, copyFile, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawnSync } from 'node:child_process';

test('QGA nonzero/uncertain execution never falls back to SSH', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'appmage-replay-'));
  const server = net.createServer();
  try {
    await mkdir(path.join(root, 'scripts/just'), { recursive: true });
    await mkdir(path.join(root, 'scripts/lib'));
    await mkdir(path.join(root, 'bin'));
    for (const relative of ['scripts/just/run.sh', 'scripts/lib/instance-args.sh'])
      await copyFile(relative, path.join(root, relative));
    const socket = path.join(root, 'qga.sock');
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socket, resolve); });
    await writeFile(path.join(root, 'scripts/lib/instance-store.sh'),
      `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify({ type: 'vm', pid: process.pid, qgaSocket: socket, sshPort: 2222 })}'\n`, { mode: 0o755 });
    await writeFile(path.join(root, 'scripts/lib/ssh-control.sh'), 'ssh_control_run() { echo replay >> "$COUNTER"; return 0; }\n');
    await writeFile(path.join(root, 'bin/python3'), '#!/bin/sh\necho dispatched >> "$COUNTER"\nexit "$TEST_EXIT"\n', { mode: 0o755 });
    for (const code of [23, 1, 255]) {
      const counter = path.join(root, `calls-${code}`);
      const result = spawnSync('bash', [path.join(root, 'scripts/just/run.sh'), '--instance', 'fixture', '--', 'mutation'],
        { env: { ...process.env, PATH: `${root}/bin:${process.env.PATH}`, COUNTER: counter, TEST_EXIT: String(code) }, encoding: 'utf8' });
      assert.equal(result.status, code, result.stderr);
      assert.equal(await readFile(counter, 'utf8'), 'dispatched\n');
    }
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});

test('SSH remote failures including 255 execute a non-idempotent command once', () => {
  for (const code of [23, 255]) {
    const script = `source scripts/lib/ssh-control.sh
ssh_control_options() { :; }
ssh_control_connect() { return 0; }
ssh() { calls=$((calls + 1)); return ${code}; }
calls=0
ssh_control_run mutation
status=$?
printf '%s:%s' "$status" "$calls"
`;
    const result = spawnSync('bash', ['-c', script], { env: { ...process.env, HOST: 'fixture', PORT: '22', SSH_USER: 'fixture' }, encoding: 'utf8' });
    assert.equal(result.stdout, `${code}:1`, result.stderr);
  }
});
