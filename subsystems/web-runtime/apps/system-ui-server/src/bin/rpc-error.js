/** Preserve typed transport failures without exposing remote stacks or payloads. */
export function rpcErrorFromFrame(value) {
  const message = typeof value?.message === "string" ? value.message.slice(0, 4096) : "RPC error";
  const code = typeof value?.code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/u.test(value.code) ? value.code : "RPC_ERROR";
  return Object.assign(new Error(message), { code });
}
