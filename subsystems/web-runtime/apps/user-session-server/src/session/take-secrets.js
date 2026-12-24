// The first import of the session server: every module after it runs without a secret in the environment.
import { takeServerSecrets } from "../runtime-kit/ServerSecrets.js";

takeServerSecrets();
