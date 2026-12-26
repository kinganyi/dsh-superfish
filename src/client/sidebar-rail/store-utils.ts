/** Small pure helpers shared by the sidebar rail store. */
import type { RailSnapshotState } from "./state.ts";

export function messageOf(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "操作失败，请稍后重试";
}
export function statusOf(error: unknown): number | undefined {
  const value = typeof error === "object" && error !== null ? (error as { status?: unknown }).status : undefined;
  return typeof value === "number" ? value : undefined;
}
export function codeOf(error: unknown): string | undefined {
  const value = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof value === "string" ? value : undefined;
}
export function without<T>(record: Readonly<Record<string, T>>, key: string): Record<string, T> {
  const next = { ...record };
  delete next[key];
  return next;
}
export const EMPTY_SNAPSHOT: RailSnapshotState = { loading: false, error: null, notReady: false, data: null };

/** A captured request ticket: its per-key epoch plus the session epoch and session at capture time. */
export interface EpochTicket { readonly epoch: number; readonly sessionEpoch: number; readonly sessionUid: string | null }
export interface EpochKeeper {
  begin(key: string): EpochTicket;
  alive(key: string, ticket: EpochTicket): boolean;
  /** Session-epoch-only check for continuations after loadContext may canonicalize the sessionUid. */
  aliveSession(ticket: EpochTicket): boolean;
  bumpSession(): void;
}

/** Monotonic per-resource epochs + one session epoch; stale responses check `alive` before setting state. */
export function createEpochKeeper(getSessionUid: () => string | null): EpochKeeper {
  const counters = new Map<string, number>();
  let sessionEpoch = 0;
  return {
    begin(key) {
      const epoch = (counters.get(key) ?? 0) + 1;
      counters.set(key, epoch);
      return { epoch, sessionEpoch, sessionUid: getSessionUid() };
    },
    alive(key, ticket) {
      return ticket.epoch === counters.get(key) && ticket.sessionEpoch === sessionEpoch && ticket.sessionUid === getSessionUid();
    },
    aliveSession(ticket) { return ticket.sessionEpoch === sessionEpoch; },
    bumpSession() { sessionEpoch += 1; },
  };
}
