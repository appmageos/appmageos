// Secrets the session server is started with (client secrets, tokens, keys): systemd gives them in the
// environment. takeServerSecrets() moves them out of it once, as the first thing the process does
// (session/take-secrets.js), so nothing it starts later can inherit them, and serverSecret() is the
// only way to read one. Rule: privilege-elevation-and-root-execution.md, "What a started program gets".

const SECRET_NAME = /(?:^|_)(?:SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|CREDENTIALS?|COOKIE|(?:API|ACCESS|PRIVATE|SIGNING|ENCRYPTION|SESSION)_?KEY)S?(?:_|$)|_KEY$/u;
// A file's path or a lifetime is no secret.
const ABOUT_A_SECRET = /_(?:FILE|PATH|DIR|DIRECTORY|TTL|TTL_MS)$/u;

const taken = new Map();

/** True for the name of a variable that holds a secret. */
export function isSecretName(name) {
  const upper = String(name).toUpperCase();
  return SECRET_NAME.test(upper) && !ABOUT_A_SECRET.test(upper);
}

/** Move every secret out of ENV. Returns the names that were moved, never a value. */
export function takeServerSecrets(env = process.env) {
  const names = Object.keys(env).filter(isSecretName);
  for (const name of names) {
    taken.set(name, env[name]);
    delete env[name];
  }
  return names;
}

/** The secret NAME this process was started with, or "". */
export function serverSecret(name) {
  return taken.get(name) || process.env[name] || "";
}
