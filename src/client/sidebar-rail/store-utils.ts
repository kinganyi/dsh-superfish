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
