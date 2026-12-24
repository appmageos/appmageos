// The account a test runs as, from the account database. Bun 1.4.5 takes os.userInfo().username from $USER, and says
// "unknown" in a container that does not set it.
import os from "node:os";
import { execFileSync } from "node:child_process";

export const account = () => ({ ...os.userInfo(), username: execFileSync("id", ["-un"], { encoding: "utf8" }).trim() });
