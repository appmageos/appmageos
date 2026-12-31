import { permissionGate } from "../../../system-ui-server/src/server/permissions/PermissionGate.js";
import { withApprovedPlaces } from "../../../system-ui-server/src/server/permissions/ApprovedPlaces.js";
import { isPermissionTag } from "../../../system-ui-server/src/server/permissions/AppPermissions.js";
import { assertPermission } from "../shared/permissions.js";
import { INSTALLED_APP, assertMayCall, callerOf } from "../shared/audience.js";
import { arrivingTask, asCaller } from "../../../system-ui-server/src/server/helpers/whose-words.js";
import { agentTaskOf, personAgreedHere } from "../../../system-ui-server/src/server/helpers/page-driver.js";
import { createPermissionPrompter } from "../../../system-ui-server/src/server/permissions/PermissionPrompt.js";
import { NEEDS_YES, askCommand, askOf, asksWith, useOsTool } from "../../../system-ui-server/src/core/asks-person.js";
import { currentActor } from "../../../system-ui-server/src/server/helpers/agent-actor.js";
import { personsYes } from "../../../system-ui-server/src/server/helpers/persons-yes.js";
import { serverText } from "../../../system-ui-server/src/server/desktop/serverText.js";
import { refusedForMarkedProgram } from "../../../system-ui-server/src/core/agent-self-services.js";
import { randomUUID } from "node:crypto";
import { tooManyValues } from "../shared/value-count.js";
import { DEFAULT_LIMITS, MessageType, errorEnvelope, resultEnvelope, protocolError } from "../shared/protocol.js";
import { validate, invalidParams } from "../runtime-kit/Validation.js";

export class RpcRouter {
  constructor({ registry, context, transport, appServer, limits = DEFAULT_LIMITS, logger = console }) {
    this.registry = registry;
    this.context = context;
    this.transport = transport;
    this.appServer = appServer;
    this.limits = { ...DEFAULT_LIMITS, ...limits };
    this.logger = logger;
    // The gate looks methods up in this registry (one registry per session).
    permissionGate.attach({ resolveMethod: (method) => registry.getRpcMethod(method), ...(appServer ? { prompter: createPermissionPrompter(appServer) } : {}) });
  }

  async handle(state, message) {
    if (message.type === MessageType.CANCEL) return this.cancel(state, message.id);
    if (message.type !== MessageType.REQUEST) throw protocolError("INVALID_MESSAGE", "Expected an RPC request");
    if (typeof message.id !== "string" && typeof message.id !== "number") throw protocolError("INVALID_REQUEST", "Request id is required");
    if (state.pending.size >= this.limits.maxPendingRequests) throw protocolError("TOO_MANY_REQUESTS", "Too many pending requests");
    if (state.pending.has(message.id)) throw protocolError("DUPLICATE_REQUEST", "Request id is already pending");

    const controller = new AbortController();
    state.pending.set(message.id, controller);
    const execution={promise:null,expired:false};
    const retire=()=>{if(state.pending.get(message.id) === controller) state.pending.delete(message.id);};
    try {
      const result = await this.#invokeBounded(state,message,controller,execution);
      this.transport.send(state, resultEnvelope(message.id, result));
    } catch (error) {
      this.logger.error?.("RPC failed", message.method, error);
      this.transport.send(state, errorEnvelope(message.id, error));
      // A machine profile refused it (helpers/machine-policy.js): the desktop's lease indicator opens
      // its panel on these words, so every refusal links to the list of what is off (cloud-try §14.4).
      if (error?.code === "MACHINE_POLICY") this.appServer?.io?.emit?.("machine-policy-refused", { feature: String(error.feature || ""), words: String(error.message || "") });
    } finally {
      if(execution.expired && execution.promise) execution.promise.then(retire,retire);
      else retire();
    }
  }

  cancel(state, id) {
    const controller = state.pending.get(id);
    if (controller) controller.abort("cancelled by client");
  }

  async invokeNested(state, method, params = {}, context = {}, signal) {
    // Only an authenticated, still-live parent RPC connection may delegate.
    // The same router path retains its permission and runtime schema checks.
    if (!state?.identity || state.closed) throw protocolError("RPC_CONTEXT_UNAVAILABLE", "Authenticated RPC context is no longer available");
    if (signal?.aborted) throw protocolError("REQUEST_CANCELLED", "Parent RPC request was cancelled");
    const request = { type: MessageType.REQUEST, id: randomUUID(), method, params, context };
    if (Buffer.byteLength(JSON.stringify(request), "utf8") > this.limits.maxMessageBytes) {
      throw protocolError("PAYLOAD_TOO_LARGE", "Nested RPC request exceeds message limit");
    }
    if(!this.registry.getRpcMethod(method).ownerAppId) return this.#invoke(state, request, signal || new AbortController().signal);
    if(state.pending.size >= this.limits.maxPendingRequests) throw protocolError("TOO_MANY_REQUESTS","Too many pending requests");
    const controller=new AbortController(),execution={promise:null,expired:false};
    const abort=()=>controller.abort(signal.reason);
    signal?.addEventListener("abort",abort,{once:true});
    state.pending.set(request.id,controller);
    const retire=()=>{signal?.removeEventListener("abort",abort);if(state.pending.get(request.id) === controller) state.pending.delete(request.id);};
    try {return await this.#invokeBounded(state,request,controller,execution);}
    finally {if(execution.expired && execution.promise) execution.promise.then(retire,retire);else retire();}
  }

  async #invokeBounded(state,message,controller,execution) {
    const privateRpc=typeof message.method === "string" && message.method.includes(".") && this.registry.getRpcMethod(message.method).ownerAppId;
    execution.promise=this.#invoke(state,message,controller.signal);
    if(!privateRpc) return execution.promise;
    let timer;
    try {
      return await Promise.race([execution.promise,new Promise((resolve,reject)=>{
        timer=setTimeout(()=>{execution.expired=true;controller.abort("request deadline");reject(protocolError("REQUEST_TIMEOUT","Private application RPC exceeded its request deadline; underlying writes may still be settling"));},this.limits.requestTimeoutMs);
      })]);
    } finally {clearTimeout(timer);}
  }

  async #invoke(state, message, signal) {
    if (typeof message.method !== "string" || !message.method.includes(".")) throw protocolError("INVALID_METHOD", "RPC method must be Component.method");
    const descriptor = this.registry.getRpcMethod(message.method);
    if (!state.identity?.userId || !state.identity?.appId || state.closed) throw protocolError("RPC_CONTEXT_UNAVAILABLE","Authenticated RPC context is required");
    // The login screen calls only what is declared for it (`loginScreen: true`), before any module loads.
    assertMayCall(state.identity, message.method, descriptor.metadata);
    // Tag-level refusal before any module loads (an installed app never loads a system-only module).
    requireCapability(state.identity, descriptor.metadata);
    const refused = permissionGate.refusal(state.identity, descriptor);
    if (refused) refuseUnless(refused, message.method);
    if (descriptor.ownerAppId && signal.aborted) throw protocolError("REQUEST_CANCELLED","Request cancelled before module loading");
    const definition = descriptor.RpcClass ? descriptor : await this.registry.resolveRpcMethod(message.method);
    requireCapability(state.identity, definition.metadata);
    refuseForAgentActor(message, state.identity, definition.metadata);
    if (definition.ownerAppId && signal.aborted) throw protocolError("REQUEST_CANCELLED","Request cancelled during module loading");
    // The schema check keeps a note for every wrong value; an installed app's call is counted first, so it can't fill the memory.
    if (callerOf(state.identity) === INSTALLED_APP && tooManyValues(message.params, this.limits.maxAppCallValues)) {
      throw protocolError("PAYLOAD_TOO_LARGE", "This call holds too many values at once");
    }
    const params = await validateAsync(definition.metadata.schema, message.params ?? {});
    const yes = needPersonsYes(message, state, definition.metadata, params);
    // With the parameters known: scoped grants (folders, settings), own-data, first-use consent.
    const decision = await permissionGate.authorize(state.identity, definition, params);
    refuseUnless(decision, message.method);
    const socket = this.transport.createSocketFacade(state);
    const req = { socket, signal, identity: state.identity, requestId: message.id }, actor = actorOf(message, state.identity);
    return asCaller(callerOf(state.identity) === INSTALLED_APP ? "app" : actor || "person", () => this.context.run({
      requestId: String(message.id), rpcMethod: message.method, userId: state.identity.userId,
      appId: state.identity.appId, osUser: state.identity.osUser, user: state.identity.user,
      session: socket.session, signal, rpcState: state,
    }, () => withApprovedPlaces(decision.places, async () => {
      const server=definition.appServerFor ? definition.appServerFor(this.appServer) : this.appServer;
      const rpc = new definition.RpcClass(req, server);
      rpc.session = socket.session;
      await rpc.initialize?.();
      if (definition.ownerAppId && signal.aborted) throw protocolError("REQUEST_CANCELLED","Request cancelled during RPC initialization");
      yes?.use();
      try {
        const result = await rpc[definition.name](params, { ...message.context, ...(actor ? { actor } : {}), signal, identity: state.identity });
        yes?.done();
        return result;
      }
      catch (error) { yes?.giveBack(); throw error; } // nothing was done: the same call may come again with the password it needed
    })), { thread: typeof message.context?.thread === "string" ? message.context.thread : null, agentTask: agentTaskOf(state.id, message.context?.endedTurn) });
  }
}

// A session capability ("area.verb" / "area:verb") is checked against the identity's own list, as
// before phase 3: job scopes carry a fixed list, a signed-in user "*", the login screen none. It comes
// from `capability:` (alongside an app-permission tag, e.g. the AI call bridge: system-only for
// apps, voip.agent.use so the login screen is refused too) or from a `permission:` that is not a tag.
function requireCapability(identity, metadata = {}) {
  if (metadata.capability) assertPermission(identity, metadata.capability);
  if (metadata.permission && !isPermissionTag(metadata.permission)) assertPermission(identity, metadata.permission);
}

// A request of the Assistant's or a stored automation's never reaches a method closed to agents
// (`agent: false`, or one of the Assistant's own controls), whoever's socket it arrives on. The mark is
// the request's own (os-cfg run with APPMAGE_ACTOR, which the Assistant's sandbox broker and every
// terminal the Assistant starts set) or the kernel's (session/peer.js). It only ever narrows.
const AGENT_ACTORS = new Set(["assistant", "automation"]);
const actorOf = (message, identity) => [message?.context?.actor, identity?.actor].find((actor) => AGENT_ACTORS.has(actor)) || null;

function refuseForAgentActor(message, identity, metadata = {}) {
  const actor = actorOf(message, identity);
  if (actor && (metadata.agent === false || refusedForMarkedProgram(message.method))) {
    throw protocolError("NOT_FOR_AGENTS", `${message.method} is for the person only; the ${actor === "assistant" ? "Assistant" : "automation"} cannot call it`);
  }
  // An answer or choice that must be the person's own (`pageOnly: true`, or a function of the inputs when only some of
  // them are) comes from one of their surfaces, never from a program.
  const personal = typeof metadata.pageOnly === "function" ? metadata.pageOnly(message.params || {}) !== false : metadata.pageOnly === true;
  // For the Assistant in this session, a method that asks a person goes by their yes instead (needPersonsYes).
  if (personal && identity?.page !== true && !(currentActor() && asksWith(metadata, message.params ?? {}))) throw protocolError("PAGE_ONLY", `${message.method} is the person's own answer or choice: it comes from a window of this computer, a notification or their phone, never from a program`);
}

/**
 * A method that asks a person with these inputs (`asksPerson`, core/asks-person.js), called by the Assistant or an
 * automation. A program of theirs can't show the card, so it hears which command of the os tool does. Within the session
 * the call carries the yes of the card, for this call only; without one it is refused, whichever way it came.
 */
function needPersonsYes(message, { identity, id: socketId }, metadata = {}, params) {
  if (!metadata.asksPerson || !asksWith(metadata, params)) return null;
  if (actorOf(message, identity)) throw protocolError("NOT_FOR_AGENTS", useOsTool(askCommand(message.method, askOf(metadata).command)));
  // A window that an agent works in (page-driver.js) may do it only as part of a command the person said yes to.
  if (!currentActor()) {
    if (arrivingTask(agentTaskOf(socketId, message.context?.endedTurn)) && !personAgreedHere(socketId)) throw protocolError("NEEDS_PERSON", NEEDS_YES);
    return null;
  }
  const yes = personsYes(message.method, message.params ?? {});
  if (!yes) throw protocolError("NEEDS_PERSON", NEEDS_YES);
  return yes;
}

/** What the card of such a call says: null when it asks nobody, { says, command, own }, or { refused } when that can't be told. */
export async function personsQuestion({ metadata = {}, params = {}, appServer, log }) {
  if (!metadata.asksPerson) return null;
  const given = await validateAsync(metadata.schema, params).catch(() => params); // a call with wrong inputs is refused when it runs
  if (!asksWith(metadata, given)) return null;
  const { command, says, own } = askOf(metadata);
  if (!says) return { command, ...(own ? { own: true } : {}) };
  try {
    const said = await says(given, appServer, await serverText(appServer));
    if (said?.refused) return { refused: String(said.refused) };
    if (typeof said === "string" && said.trim()) return { command, says: said.trim(), ...(own ? { own: true } : {}) };
  } catch (error) { log?.warn?.("What a call would do could not be looked up", { error: error?.message }); }
  return { refused: "What this would do could not be looked up, so nobody was asked and nothing was done." };
}

function refuseUnless(decision, method) {
  if (decision.ok) return;
  throw protocolError("PERMISSION_DENIED", `${method} needs the "${decision.permission || "untagged"}" permission (${decision.reason})`);
}

async function validateAsync(schema, params) {
  if (schema?.safeParseAsync) {
    const result = await schema.safeParseAsync(params);
    if (!result.success) throw invalidParams(result.error?.issues);
    return result.data;
  }
  return validate(schema, params);
}
