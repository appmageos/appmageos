import crypto from "node:crypto";
import { Logger } from "@appmage/app-sdk/server";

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
    op.message = `Failed: ${op.error}`;
    op.completedAt = new Date().toISOString();
    op.updatedAt = op.completedAt;

    this.abortControllers.delete(id);
    this.eventBus.publish("operation.failed", {
      source: "operation",
      payload: { operation: op }
    });
  }

  cancelOperation(id) {
    const op = this.operations.get(id);
    const controller = this.abortControllers.get(id);
    if (!op || op.status !== "running") return false;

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
