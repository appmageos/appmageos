import { mailArgument, openMailConnection } from "../accounts/MailConnection.js";

const STEP_MS = 30_000;
/** A server checks a mail for viruses and spam before it answers; giving up early would send it again. */
const ACCEPT_MS = 5 * 60_000;

/** An answer of the server that says no. `smtpStage` tells what it said no to. */
const refusal = (stage, code, text, extra = {}) => Object.assign(new Error(`SMTP ${stage} answered ${code}: ${text.trim().slice(0, 300)}`), { code: "SMTP_REFUSED", smtpCode: code, smtpStage: stage, ...extra });

/**
 * Sends one message and returns once the server has taken it. Every error says whether the mail can have gone out:
 * `deliveryUnknown` is true only when the whole message was handed over and no answer came, so a retry never makes a
 * second copy by mistake. Any answer after that one no longer matters: the mail is sent.
 */
export async function sendOverSmtp({ host, port, user, password, from, recipients, raw, ca, stepMs = STEP_MS, acceptMs = ACCEPT_MS }) {
  const envelope = { from: mailArgument(from), to: recipients.map(mailArgument) };
  const { socket, greeted } = await openMailConnection({ protocol: "smtp", host, port, timeoutMs: 15000, ca });
  let handedOver = false;
  try {
    let text = "", waiting = null, ended = null;
    const settle = () => {
      if (!waiting) return;
      const end = /^(\d{3}) [^\n]*\n/mu.exec(text);
      if (end) {
        const answer = { code: Number(end[1]), text: text.slice(0, end.index + end[0].length) };
        text = text.slice(end.index + end[0].length);
        waiting.resolve(answer);
      } else if (ended || text.length > 65536) waiting.reject(ended || new Error("Mail server answer is too long"));
    };
    socket.on("data", (chunk) => { text += chunk.toString("latin1"); settle(); });
    socket.on("error", (error) => { ended ||= error; settle(); });
    socket.on("close", () => { ended ||= Object.assign(new Error("The mail server closed the connection"), { code: "ECONNRESET" }); settle(); });

    const answer = async (ms = stepMs) => {
      let timer;
      try {
        return await new Promise((resolve, reject) => {
          waiting = { resolve, reject };
          timer = setTimeout(() => reject(Object.assign(new Error("The mail server did not answer in time"), { code: "ETIMEDOUT" })), ms);
          settle();
        });
      } finally { clearTimeout(timer); waiting = null; }
    };
    const say = async (stage, line, extra) => {
      socket.write(`${line}\r\n`);
      const said = await answer();
      if (said.code >= 400) throw refusal(stage, said.code, said.text, extra);
      return said;
    };

    if (!greeted) {
      const hello = await answer();
      if (hello.code >= 400) throw refusal("connect", hello.code, hello.text);
    }
    await say("hello", "EHLO appmage.local");
    await say("sign-in", "AUTH LOGIN");
    await say("sign-in", Buffer.from(user).toString("base64"));
    await say("sign-in", Buffer.from(password).toString("base64"));
    await say("sender", `MAIL FROM:<${envelope.from}>`);
    // One refused address stops the mail: sent to the others only, it would look sent to everybody.
    for (const address of envelope.to) await say("recipient", `RCPT TO:<${address}>`, { address });
    await say("message", "DATA");

    handedOver = true;
    socket.write(`${raw.replace(/\r?\n/gu, "\r\n").replace(/^\./gmu, "..").replace(/\r\n$/u, "")}\r\n.\r\n`);
    const taken = await answer(acceptMs);
    handedOver = false;
    if (taken.code >= 400) throw refusal("message", taken.code, taken.text);
    socket.write("QUIT\r\n");
    socket.end();
    return { accepted: true };
  } catch (error) {
    socket.destroy();
    error.deliveryUnknown = handedOver;
    throw error;
  }
}
