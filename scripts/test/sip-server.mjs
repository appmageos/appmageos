// A phone exchange for the live scripts, thrown away afterwards: Asterisk in a container on the machine under test.
// Its network has no way out and it knows no line to any phone company, so a call can reach only what is written here:
// numbers that Asterisk itself answers, and callers it plays itself. The accounts are made up for one run.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomBytes, randomUUID } from "node:crypto";

const exec = promisify(execFile);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Pinned: Asterisk certified 22.8-cert6. */
export const IMAGE = "docker.io/andrius/asterisk@sha256:22dab28c73aabc7c28623f9e1e25cbd4735ec78e4c21060e3b88c1efbdfcacb9";
/** Who answers which number: `answers` takes the call and stays quiet, `rings` never does, `keys` writes down the keys it hears.
 * `other` counts who arrives, one dot each, and sounds a tone: without any sound Asterisk never says that a transfer worked. */
export const NUMBERS = Object.freeze({ answers: "700", rings: "701", keys: "702", other: "703", busy: "704", nobody: "799" });

/** The settings of the exchange, one text per file of /etc/asterisk. */
export function settings(accounts) {
  const each = (text) => accounts.map(text).join("\n");
  return {
    "asterisk.conf": "[options]\nverbose = 3\n",
    "logger.conf": "[general]\n[logfiles]\nconsole => notice,warning,error,verbose\n",
    "modules.conf": `[modules]\nautoload = yes\n${["app_voicemail_imap", "cdr_adaptive_odbc", "cel_odbc", "chan_console", "chan_iax2", "chan_mobile", "chan_websocket", "func_odbc", "res_ari", "res_config_curl", "res_config_odbc", "res_config_sqlite3", "res_hep", "res_hep_pjsip", "res_hep_rtcp", "res_odbc", "res_odbc_transaction", "res_websocket_client"].map((name) => `noload = ${name}.so`).join("\n")}\n`,
    "rtp.conf": "[general]\nrtpstart = 20000\nrtpend = 20100\n",
    "voicemail.conf": `[general]\nformat = wav\npollmailboxes = yes\npollfreq = 2\n[default]\n${each(({ name }) => `${name} => 0000,${name}`)}\n`,
    "pjsip.conf": `[udp]\ntype = transport\nprotocol = udp\nbind = 0.0.0.0:5060\n[tcp]\ntype = transport\nprotocol = tcp\nbind = 0.0.0.0:5060\n${each(({ name, password }) => `
[${name}]
type = endpoint
context = lines
disallow = all
allow = alaw,ulaw
direct_media = no
auth = ${name}
aors = ${name}
mwi_subscribe_replaces_unsolicited = yes
[${name}]
type = auth
auth_type = userpass
username = ${name}
password = ${password}
[${name}]
type = aor
max_contacts = 2
remove_existing = yes
mailboxes = ${name}@default`)}\n`,
    // lines: what the accounts can call. callers: "<last four digits>-<account>" rings that account; what became of it is kept.
    "extensions.conf": `[lines]
exten => ${NUMBERS.answers},1,Answer()
 same => n,Wait(600)
exten => ${NUMBERS.rings},1,Ringing()
 same => n,Wait(600)
exten => ${NUMBERS.keys},1,Answer()
 same => n(next),Read(key,,1,,1,60)
 same => n,Set(DB(live/keys)=\${DB(live/keys)}\${key})
 same => n,Goto(next)
exten => ${NUMBERS.other},1,Set(DB(live/transferred)=\${DB(live/transferred)}.)
 same => n,Answer()
 same => n,Playtones(425)
 same => n,Wait(600)
exten => ${NUMBERS.busy},1,Busy(5)
[callers]
exten => _XXXX-.,1,Set(CALLERID(all)=<+1202555\${CUT(EXTEN,-,1)}>)
 same => n,Dial(PJSIP/\${CUT(EXTEN,-,2)},60,g)
 same => n,Set(DB(live/caller\${CUT(EXTEN,-,1)})=\${DIALSTATUS})
`,
  };
}

/** What the phone last asked for in its call with a number: "sendrecv", "sendonly", "inactive" ... from the exchange's own log. */
export function lastDirection(log, number) {
  let found = null;
  for (const part of log.split(/^<--- /mu).slice(1)) {
    if (!/^Received SIP request/u.test(part) || !/^INVITE /mu.test(part)) continue;
    if (!new RegExp(`^(?:To|t):.*sip:\\+?${number}@`, "imu").test(part)) continue;
    found = /^a=(sendrecv|sendonly|recvonly|inactive)\s*$/mu.exec(part)?.[1] || "sendrecv";
  }
  return found;
}

/**
 * @param {{ names: string[], engine?: string, run?: Function }} options names: the accounts to make, lower-case letters and digits
 * @returns the exchange: `accounts[name]` for AccountRpc.addAccount; `ring`, `calls`, `value`, `direction`, `leaveVoicemail`; `close()`
 */
export async function startSipServer({ names, engine = "podman", run = exec }) {
  if (!names.length || !names.every((name) => /^[a-z][a-z0-9]{3,31}$/u.test(name))) throw new Error("An account is named with letters and digits");
  const call = async (...args) => (await run(engine, args, { timeout: 5 * 60_000, maxBuffer: 16 * 1024 * 1024 })).stdout.trim();
  const own = `appmage-live-sip-${randomUUID().slice(0, 8)}`;
  const had = await call("image", "inspect", IMAGE).then(() => true, () => false);
  const people = names.map((name) => ({ name, password: randomBytes(12).toString("hex") }));
  const server = { accounts: {} };

  /** The container and its network go, with everything in them; the image too, unless it was there before. */
  server.close = async () => {
    await call("rm", "-f", "-v", own).catch(() => {});
    await call("network", "rm", own).catch(() => {});
    if (!had) await call("image", "rm", IMAGE).catch(() => {});
    if ((await call("ps", "-a", "--format", "{{.Names}}")).split("\n").includes(own)) throw new Error(`The test exchange is still there: ${own}`);
    if ((await call("network", "ls", "--format", "{{.Name}}")).split("\n").includes(own)) throw new Error(`The test network is still there: ${own}`);
  };
  const cli = (command) => call("exec", own, "asterisk", "-rx", command);

  try {
    if (!had) await call("pull", "-q", IMAGE);
    await call("network", "create", "--internal", own);
    const texts = Object.entries(settings(people)).map(([name, text]) => `echo ${Buffer.from(text).toString("base64")} | base64 -d > /etc/asterisk/${name}`).join(" && ");
    await call("run", "-d", "--name", own, "--network", own, "--entrypoint", "sh", IMAGE, "-c", `rm -f /etc/asterisk/* && ${texts} && chown -R asterisk:asterisk /etc/asterisk /var/spool/asterisk && exec asterisk -f -U asterisk`);
    server.address = await call("inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", own);
    if (!/^\d+\.\d+\.\d+\.\d+$/u.test(server.address)) throw new Error("The test exchange has no address");
    const end = Date.now() + 60_000;
    while (!(await cli("pjsip show endpoints").catch(() => "")).includes(names[0])) {
      if (Date.now() > end) throw new Error("The test exchange did not start");
      await pause(500);
    }
    await cli("pjsip set logger on");
  } catch (error) { await server.close().catch(() => {}); throw error; }

  for (const { name, password } of people) {
    server.accounts[name] = { providerId: "sip-voip", label: name, username: name, displayName: name, services: { voip: { enabled: true } },
      credentials: { server: server.address, port: 5060, transport: "UDP", username: name, password, mediaEncryption: "none", natTraversal: "none" } };
  }
  const known = (name) => { if (!server.accounts[name]) throw new Error(`No such test account: ${name}`); return name; };
  /** The calls at the exchange, one per line it holds with a phone: { account, number, state }. */
  server.calls = async () => (await cli("core show channels concise")).split("\n").map((line) => line.split("!")).filter(([channel]) => channel.startsWith("PJSIP/"))
    .map(([channel, , number, , state]) => ({ account: channel.slice(6).replace(/-[0-9a-f]+$/u, ""), number, state }));
  server.registered = async (name) => new RegExp(`${known(name)}/sip:`, "u").test(await cli("pjsip show contacts"));
  /** Somebody calls the account from +1202555<digits>; `value("caller<digits>")` says how it ended. */
  server.ring = async (name, digits) => {
    if (!/^01\d\d$/u.test(digits)) throw new Error("A made-up number ends in 0100 to 0199");
    await cli(`channel originate Local/${digits}-${known(name)}@callers application Wait 600`);
  };
  server.value = async (key) => /^Value: (.*)$/mu.exec(await cli(`database get live ${key}`))?.[1] ?? null;
  server.direction = async (number) => lastDirection((await run(engine, ["logs", own], { maxBuffer: 64 * 1024 * 1024 })).stdout, number);
  server.leaveVoicemail = async (name) => {
    const box = `/var/spool/asterisk/voicemail/default/${known(name)}/INBOX`;
    await call("exec", own, "sh", "-c", `mkdir -p ${box} && printf '[message]\\norigmailbox=${name}\\ncallerid=<+12025550110>\\nduration=1\\n' > ${box}/msg0000.txt && head -c 8000 /dev/zero > ${box}/msg0000.wav && chown -R asterisk:asterisk /var/spool/asterisk/voicemail`);
  };
  server.cli = cli;
  return server;
}
