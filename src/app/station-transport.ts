/**
 * Layer 3 — Remote Station transport contract shared by `StationProvisioner` (host) and
 * `StationRelay` (app).
 *
 * The transport speaks a single static remote op at a time; every dynamic value travels inside
 * the op payload (UTF-8 JSON over stdin for the production OpenSSH implementation). Nothing in
 * this module touches child_process, the filesystem, or the network — the host adapter
 * `src/host/station-ssh.ts` is the only production implementation and tests inject a fake.
 */
import type { RuntimeNodeView } from "../domain/runtime-stations.ts";

export type StationOp =
  | "probe"
  | "initialize"
  | "enqueue"
  | "status"
  | "fetch_outbox"
  | "fetch_artifact"
  | "ack"
  | "remove_autostart";

export const STATION_TRANSPORT_OPS: readonly StationOp[] = Object.freeze([
  "probe",
  "initialize",
  "enqueue",
  "status",
  "fetch_outbox",
  "fetch_artifact",
  "ack",
  "remove_autostart",
]);

export interface StationTransportTarget {
  readonly nodeId: string;
  readonly host: string;
  readonly sshUser: string;
  readonly port: number;
}

export interface StationTransportCallOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
}

export interface StationTransportCall {
  readonly target: StationTransportTarget;
  readonly op: StationOp;
  readonly payload?: Record<string, unknown>;
  readonly options?: StationTransportCallOptions;
}

export interface StationTransportOk {
  readonly ok: true;
  readonly op: StationOp;
  /** Structured operation result returned by the remote bootstrap (`data` of the wire envelope). */
  readonly data: Record<string, unknown>;
}

export interface StationTransportFailure {
  readonly ok: false;
  readonly code: string;
  readonly message: string;
  /** Short, non-sensitive diagnostic code suffix (never raw stderr or machine paths). */
  readonly detail?: string;
}

export type StationTransportResult = StationTransportOk | StationTransportFailure;

export interface StationTransport {
  call(call: StationTransportCall): Promise<StationTransportResult>;
}

export function stationTargetFromNode(node: RuntimeNodeView): StationTransportTarget {
  return { nodeId: node.nodeId, host: node.host, sshUser: node.sshUser, port: node.port };
}

export function isPlainStationRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function transportOk(op: StationOp, data: unknown): StationTransportOk {
  return { ok: true, op, data: isPlainStationRecord(data) ? data : {} };
}

export function transportFailure(code: string, message: string, detail?: string): StationTransportFailure {
  return { ok: false, code, message, ...(detail !== undefined ? { detail } : {}) };
}

/** Clamp a user/logger bound string without breaking surrogate pairs. */
export function clipStationText(raw: unknown, maxChars: number): string {
  const text = typeof raw === "string" ? raw : String(raw ?? "");
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  let out = "";
  for (const ch of text) {
    if (out.length + ch.length > Math.max(0, maxChars - 1)) break;
    out += ch;
  }
  return `${out}…`;
}
