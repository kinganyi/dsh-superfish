import type {
  CompanionArchive, CompanionMessage, CompanionPreferences, CompanionProfile,
  CompanionQuestion, CompanionRecord, CompanionRecordInput, CompanionThread, CompanionTurn,
} from "../../domain/companion.ts";
import type { HomeSnapshot } from "../../domain/home.ts";
import { fetchSuperfish, jsonRequestInit } from "../api.ts";

export const labels = { memory: "长期记忆", commitment: "待办", reflection: "反思笔记", origin: "背景资料" } as const;
export type Kind = keyof typeof labels;
export type Shelf = Kind | "threads";

/** Host-side forget propagation report (Phase II P2, safe: ids/kinds/counters only). */
export interface CompanionForgottenThreadSummary {
  readonly threadId: string;
  readonly summaryId?: string;
  readonly version?: number;
}
export interface CompanionForgetReport {
  readonly recordId: string;
  readonly kind: Kind;
  readonly deleted: boolean;
  readonly retiredCoreMemoryIds: readonly string[];
  readonly rejectedCoreMemoryProposalIds: readonly string[];
  readonly invalidatedThreads: readonly CompanionForgottenThreadSummary[];
  readonly warnings: readonly string[];
  readonly partial: boolean;
  readonly auditId?: string | null;
}

function request<T>(path: string, body?: unknown, signal?: AbortSignal) {
  return fetchSuperfish<T>("/companion" + path, {
    ...(body ? jsonRequestInit(body) : {}), signal,
    timeoutMs: path === "/ask" ? 76000 : 15000,
  });
}
export const personal = {
  home: () => request<HomeSnapshot>(""),
  threads: (query: string) => request<CompanionThread[]>("/threads?" + query),
  records: (query: string) => request<CompanionRecord[]>("/records?" + query),
  messages: (thread: string, offset = 0) => request<CompanionMessage[]>("/messages?thread=" + encodeURIComponent(thread) + "&offset=" + offset),
  message: (id: string) => request<CompanionMessage | null>("/message?id=" + encodeURIComponent(id)),
  turn: (q: CompanionQuestion, signal: AbortSignal) => request<CompanionTurn>("/ask", q, signal),
  history: (id: string) => request<CompanionRecord[]>("/history?id=" + encodeURIComponent(id)),
  save: (body: CompanionRecordInput) => request<CompanionRecord>("/save", body),
  proposal: (body: { messageId: string; decision: "save" | "dismiss"; validUntil?: string | null }) =>
    request<{ readonly decision: "saved"; readonly record: CompanionRecord } | { readonly decision: "dismissed"; readonly messageId: string; readonly dismissedAt: string }>("/proposal", body),
  preferences: (body: CompanionPreferences) => request<CompanionProfile>("/preferences", body),
  // Legacy/disabled hosts return a boolean; V2-enabled hosts return a propagation report.
  forget: (id: string) => request<boolean | CompanionForgetReport>("/forget", {id}),
  deleteThread: (id: string) => request<boolean>("/delete-thread", {id}),
  export: () => request<CompanionArchive>("/export"),
};

export function localTime(iso?: string | null, input = false) {
  if (!iso) return "";
  if (iso.length === 10) return iso + (input ? "T00:00" : "");
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "";
  const wall = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
  const stamp = wall.toISOString().slice(0,16);
  return input ? stamp : stamp.replace("T"," ");
}
/** `<input type="date">` value for a stored UTC retention instant (the stored UTC calendar date). */
export function validUntilDate(iso?: string | null) {
  if (!iso) return "";
  const date = new Date(iso);
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0,10) : "";
}
export function modelLabel(data: HomeSnapshot) {
  const {modelRef} = data.profile;
  if (modelRef === "local" || !data.hasRuntime) return "本地查询";
  return (modelRef || data.defaultRef)?.replace(/^model:/,"") || "本地查询";
}
