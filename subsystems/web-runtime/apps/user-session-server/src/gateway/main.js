import { startGateway } from "./index.js";
import { Logger } from "../runtime-kit/index.js";

const log = Logger.getLogger("os-core", "GatewayMain");
const server = await startGateway();
log.info(`AppMage gateway listening on ${server.hostname}:${server.port}`);
