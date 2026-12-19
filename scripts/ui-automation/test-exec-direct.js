const termOutput = document.querySelector('.machines-term-output');
const rpcCall = (method, params) => window.appClient.rpcClient.call(method, params);

const comps = await rpcCall('MachinesComponentRpc.list', { scope: 'user' });
const comp = comps.find(c => c.name === 'alpine-builder');
if (comp) {
  const res = await rpcCall('MachinesComponentRpc.exec', {
    id: comp.id,
    command: 'cat /etc/os-release',
    scope: 'user'
  });
  if (termOutput) {
    termOutput.innerHTML += `\n$ cat /etc/os-release\n${res.output || ''}\nroot@alpine-builder:/# `;
  }
  return { ok: true, output: res.output };
}
return { ok: false, error: 'Component not found' };
