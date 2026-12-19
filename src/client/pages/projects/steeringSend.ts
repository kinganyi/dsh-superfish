/**
 * Single-flight send coordinator for project steering / room messages
 * (`src/client/pages/projects/steeringSend.ts`).
 *
 * The composer's React `sending` flag is render-scoped: two events in the same
 * task, or a remount after switching projects while a POST is still in flight,
 * can both observe `sending === false`. This module-level registry shares the
 * in-flight promise for the same `{project, room, payload}` so a repeated
 * submit becomes an idempotent wait on the first request instead of a second
 * POST. A new payload (or any submit after the first request settles) still
 * starts its own request.
 */
import type { ChatDraft } from "./ChatComposer.tsx";

interface SendFlight {
  readonly signature: string;
  readonly promise: Promise<unknown>;
}

const inFlight = new Map<string, SendFlight>();

/** Stable per-room key; the NUL separator cannot collide with project keys/room ids. */
export function steeringRoomFlightKey(projectKey: string, roomId: string): string {
  return projectKey + "\u0000" + roomId;
}

/** Canonical signature for the exact draft fields a send transmits. */
export function steeringDraftSignature(
  draft: Pick<ChatDraft, "body" | "recipient" | "attachments" | "reply"> | null | undefined,
): string {
  if (!draft) return "";
  return JSON.stringify({
    body: draft.body,
    recipient: draft.recipient,
    attachments: draft.attachments,
    reply: draft.reply,
  });
}

/** Signature of the exact payload object passed to the send endpoint. */
export function steeringPayloadSignature(payload: unknown): string {
  return JSON.stringify(payload);
}

/**
 * Run `start` at most once for the same `(flightKey, signature)` while the
 * first promise is unsettled. The registry entry is released for both
 * fulfilment and rejection, so a genuine retry after a failure is allowed.
 */
export function runSteeringSendOnce<T>(
  flightKey: string,
  signature: string,
  start: () => Promise<T>,
): Promise<T> {
  const existing = inFlight.get(flightKey);
  if (existing && existing.signature === signature) {
    return existing.promise as Promise<T>;
  }
  const promise = start();
  const entry: SendFlight = { signature, promise };
  inFlight.set(flightKey, entry);
  promise.then(
    () => {
      if (inFlight.get(flightKey) === entry) inFlight.delete(flightKey);
    },
    () => {
      if (inFlight.get(flightKey) === entry) inFlight.delete(flightKey);
    },
  );
  return promise;
}
