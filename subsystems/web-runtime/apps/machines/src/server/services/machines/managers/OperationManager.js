import crypto from "node:crypto";
import { Logger } from "@appmage/app-sdk/server";

const LATE = Symbol("late");

/**
 * OperationManager — Manages Asynchronous Cancellable Background Tasks
 */
export class OperationManager {
  constructor({ eventBus }) {
    this.eventBus = eventBus;
    this.operations = new Map(); // id -> operationState
    this.abortControllers = new Map(); // id -> AbortController
    this.log = Logger.getLogger("machines-operation-manager");
  }

  createOperation(type, description, metadata = {}) {
    const id = crypto.randomUUID();
    const abortController = new AbortController();
    this.abortControllers.set(id, abortController);

    const op = {
      id,
      type,
      description,
      status: "running",
      progress: 0,
      message: "Starting operation",
      metadata,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedAt: null,
      error: null
    };

    this.operations.set(id, op);
    this.eventBus.publish("operation.created", {
      source: "operation",
      payload: { operation: op }
    });

    return { id, signal: abortController.signal };
  }

  /**
   * Runs WORK and gives its result. A caller that can't wait for all of it names a time (`ms`): after that it gets
   * { stillRunning: true, operationId, message } and the work goes on as an operation, whose end `operation inspect` tells.
   * Without this a caller with a time limit of its own reported a failure for a machine that was still being made, and asking
   * again would have made a second one.
   */
  async answerWithin(ms, { type, description, metadata = {} }, work) {
    if (!ms) return await work();
    const running = Promise.resolve().then(work);
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(resolve, ms, LATE); });
    const first = await Promise.race([running, late]).finally(() => clearTimeout(timer));
    if (first !== LATE) return first;
    const { id } = this.createOperation(type, description, { ...metadata, cancellable: false });
    this.updateProgress(id, 0, "Still running");
    running.then((result) => {
      if (result?.endUnknown) this.endUnknown(id);
      else this.completeOperation(id, result && typeof result === "object" ? result : { value: result });
    }, (error) => {
      if (error?.code === "OPERATION_PENDING") this.endUnknown(id);
      else this.failOperation(id, error);
    });
    return { stillRunning: true, operationId: id,
      message: `Not finished yet: ${description}. It goes on by itself, so don't start it again. "machines operation inspect ${id}" tells when it is done and whether it failed.` };
  }

  updateProgress(id, progress, message) {
    const op = this.operations.get(id);
    if (!op || op.status !== "running") return;

    op.progress = Math.min(100, Math.max(0, progress));
    if (message) op.message = message;
    op.updatedAt = new Date().toISOString();

    this.eventBus.publish("operation.progress", {
      source: "operation",
      payload: { id, progress: op.progress, message: op.message }
    });
  }

  completeOperation(id, result = {}) {
    const op = this.operations.get(id);
    if (!op || op.status !== "running") return;   // a cancelled/failed operation is never relabelled completed

    op.status = "completed";
    op.progress = 100;
    op.message = "Completed successfully";
    op.completedAt = new Date().toISOString();
    op.updatedAt = op.completedAt;
    op.result = result;

    this.abortControllers.delete(id);
    this.eventBus.publish("operation.completed", {
      source: "operation",
      payload: { operation: op }
    });
  }

  failOperation(id, error) {
    const op = this.operations.get(id);
    if (!op || op.status !== "running") return;

    op.status = "failed";
    op.error = error instanceof Error ? error.message : String(error);
    if (error?.code) op.errorCode = String(error.code);
    op.message = `Failed: ${op.error}`;
    op.completedAt = new Date().toISOString();
    op.updatedAt = op.completedAt;

    this.abortControllers.delete(id);
    this.eventBus.publish("operation.failed", {
      source: "operation",
      payload: { operation: op }
    });
  }

  /** Our own wait has ended, the engine may still be at work: neither done nor failed. */
  endUnknown(id) {
    const op = this.operations.get(id);
    if (!op || op.status !== "running") return;

    op.status = "unknown";
    op.message = "The engine has not said how this ended and may still be at work. Look at the machine itself; don't start it again.";
    op.completedAt = new Date().toISOString();
    op.updatedAt = op.completedAt;

    this.abortControllers.delete(id);
    this.eventBus.publish("operation.unknown", {
      source: "operation",
      payload: { operation: op }
    });
  }

  cancelOperation(id) {
    const op = this.operations.get(id);
    const controller = this.abortControllers.get(id);
    if (!op || op.status !== "running") return false;
    if (op.metadata?.cancellable === false) throw Object.assign(new Error("This can't be cancelled; it ends by itself."), { code: "NOT_CANCELLABLE" });

    controller?.abort();
    this.abortControllers.delete(id);

    op.status = "cancelled";
    op.message = "Operation cancelled by user";
    op.completedAt = new Date().toISOString();
    op.updatedAt = op.completedAt;

    this.eventBus.publish("operation.cancelled", {
      source: "operation",
      payload: { operation: op }
    });

    return true;
  }

  getOperation(id) {
    return this.operations.get(id) || null;
  }

  listOperations() {
    return Array.from(this.operations.values());
  }
}
