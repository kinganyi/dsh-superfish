/**
 * Remote Avatar Worker v2 transport port (Phase1A runtime revision).
 *
 * The app-layer `AvatarRelay` only knows this narrow file/IPC contract. Production uses OpenSSH
 * (`src/host/avatar-ssh.ts`); tests inject a fake transport backed by real temporary files. No
 * arbitrary remote command or shell string is ever accepted from the Relay or a model.
 */
export interface AvatarTransportTarget {
  readonly nodeId: string;
  readonly host: string;
  readonly sshUser: string;
  readonly port: number;
  /** Absolute remote station workDir (must contain home/workspace/station). */
  readonly workDir: string;
}

export type AvatarTransportOp =
  | "ping"
  | "mkdir"
  | "read_file"
  | "write_file"
  | "remove_file"
  | "probe"
  | "list_dir"
  | "provision_key"
  /** Fixed, read-only `whoami /user /fo csv /nh` on the node (SSH user SID discovery). */
  | "whoami_sid"
  /** Fixed, read-only version + entry SHA-256 of the installed dsh-mcp-client beside dshEntry. */
  | "mcp_client_info";

export interface AvatarTransportCallOptions {
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly signal?: AbortSignal;
}

export interface AvatarTransportCall {
  readonly target: AvatarTransportTarget;
  readonly op: AvatarTransportOp;
  readonly payload?: Record<string, unknown>;
  readonly options?: AvatarTransportCallOptions;
}

export type AvatarTransportResult =
  | { readonly ok: true; readonly op: AvatarTransportOp; readonly data: Record<string, unknown> }
  | { readonly ok: false; readonly code: string; readonly message: string; readonly retryable?: boolean };

export interface AvatarTransportPutInput {
  readonly target: AvatarTransportTarget;
  /** POSIX relative path below workDir; validated by the transport, never absolute. */
  readonly relPath: string;
  readonly content: Buffer;
  /** When true (default), an existing identical file is idempotent, a differing file is rejected. */
  readonly idempotentExisting?: boolean;
  readonly options?: AvatarTransportCallOptions;
}

export interface AvatarTransportGetInput {
  readonly target: AvatarTransportTarget;
  readonly relPath: string;
  readonly maxBytes?: number;
  readonly options?: AvatarTransportCallOptions;
}

export type AvatarTransportPutResult =
  | { readonly ok: true; readonly bytes: number; readonly sha256: string; readonly idempotent: boolean }
  | { readonly ok: false; readonly code: string; readonly message: string; readonly retryable?: boolean };

export type AvatarTransportGetResult =
  | { readonly ok: true; readonly bytes: number; readonly sha256: string; readonly content: Buffer }
  | { readonly ok: false; readonly code: string; readonly message: string; readonly retryable?: boolean };

export interface AvatarStationTransport {
  call(call: AvatarTransportCall): Promise<AvatarTransportResult>;
  putFile(input: AvatarTransportPutInput): Promise<AvatarTransportPutResult>;
  getFile(input: AvatarTransportGetInput): Promise<AvatarTransportGetResult>;
}

export const AVATAR_TRANSPORT_OPS: readonly AvatarTransportOp[] = Object.freeze([
  "ping", "mkdir", "read_file", "write_file", "remove_file", "probe", "list_dir", "provision_key",
  "whoami_sid", "mcp_client_info",
]);

/** Relative POSIX path below the station workDir: no traversal, drive, ADS, control characters. */
export function isSafeAvatarRelPath(raw: unknown): raw is string {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 500) return false;
  if (/[\u0000-\u001f\u007f]/.test(raw)) return false;
  if (raw.includes("\\") || raw.includes(":") || raw.startsWith("/")) return false;
  const parts = raw.split("/");
  if (parts.length === 0 || parts.length > 24) return false;
  for (const p of parts) {
    if (p === "" || p === "." || p === "..") return false;
    if (p.endsWith(".") || p.endsWith(" ")) return false;
  }
  return true;
}

/** Validate a remote absolute Windows directory path from RuntimeNode.workDir. */
export function isSafeRemoteWorkDir(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const p = raw.trim();
  if (p.length < 4 || p.length > 240) return false;
  if (/[\u0000-\u001f\u007f"<>|?*]/.test(p)) return false;
  if (!/^[A-Za-z]:\\/.test(p)) return false;
  if (p.split(/[\\/]/).some((seg) => seg === "..")) return false;
  const resolvedLike = p.replaceAll("/", "\\").replace(/\\+$/, "");
  return resolvedLike.length >= 3 && !resolvedLike.endsWith(":");
}

export function avatarRemoteRel(endpointId: string, ...parts: readonly string[]): string {
  for (const part of [endpointId, ...parts]) {
    if (typeof part !== "string" || part.length === 0 || /[\\/:*?"<>|\u0000-\u001f]/.test(part) || part === "." || part === "..") {
      throw new Error("unsafe avatar remote path segment");
    }
  }
  return ["station", "avatars", endpointId, ...parts].join("/");
}
