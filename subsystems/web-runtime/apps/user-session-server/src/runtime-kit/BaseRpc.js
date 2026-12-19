import { BaseClass } from "./BaseClass.js";

export class BaseRpc extends BaseClass {
  constructor(req, appServer) {
    super(appServer);
    this.req = req;
    this.socket = req?.socket;
  }
}
