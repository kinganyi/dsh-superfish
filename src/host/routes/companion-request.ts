import type { IncomingMessage, ServerResponse } from "node:http";

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Canonical decimal, including zero for offsets. Each route retains its own limit range. */
export function parsePageInteger(raw: string): number | null {
  return /^(?:0|[1-9]\d{0,6})$/.test(raw) ? Number(raw) : null;
}

function attach(target: IncomingMessage | ServerResponse, event: string, listener: () => void): () => void {
  try {
    target.on(event, listener);
  } catch {
    // Some in-process requests have no event API.
    return () => {};
  }
  return () => {
    try {
      target.off(event, listener);
    } catch {
      // Always allow cleanup of the other listener.
    }
  };
}

export function openRequestAbortScope(req: IncomingMessage, res: ServerResponse) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (res.destroyed || res.writableEnded === true) abort();
  const detachReq = attach(req, "aborted", abort);
  const detachRes = attach(res, "close", () => {
    if (res.writableEnded !== true) abort();
  });
  return {
    signal: controller.signal,
    cleanup() {
      detachReq();
      detachRes();
    },
  };
}
