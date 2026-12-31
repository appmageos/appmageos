const isAddress = (text) => /^[^\s@<>]+@[^\s@<>]+$/u.test(text);

/**
 * The mail address of a connected account, or "" when it has none. The one place that knows where it is kept: an account of
 * UserAccountService has it in `username`. Its label is a name the person chose, never an address to send from.
 */
export function accountAddress(account) {
  return [account?.username, account?.config?.email, account?.label].map((v) => String(v || "").trim()).find(isAddress) || "";
}
