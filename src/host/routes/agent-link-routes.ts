/**
 * Agent Link owner-only HTTP routes (`src/host/routes/agent-link-routes.ts`).
 *
 * Mounted behind `/superfish/api` (subpath `/agent-links/*`) by the host assembler. This module
 * only authenticates the owner, validates the wire shape strictly, forwards the validated input to
 * an injected {@link AgentLinkRoutePorts} implementation, validates/whitelists the result and maps
 * failures to safe envelopes. It never starts an application, executes a path, reads credentials or
 * re-implements binding/relay business rules.
 *
 * Error semantics (all routes answer through the shared success-data envelope):
 *  - Every `/agent-links` (or `/agent-links/*`) request calls `requireOwner()` FIRST. Non-owners get
 *    the host's `403 OWNER_REQUIRED` without any input parsing or port call.
 *  - Exact paths/methods only: `404 AGENT_LINK_NOT_FOUND` / `405 AGENT_LINK_METHOD_NOT_ALLOWED`.
 *  - Missing ports object or missing endpoint method: `503 AGENT_LINK_UNAVAILABLE`.
 *  - Malformed query/body: `400 AGENT_LINK_INVALID_INPUT`, `AGENT_LINK_UNKNOWN_FIELD` or
 *    `AGENT_LINK_DUPLICATE_FIELD` (messages name internal fields only and never echo caller values).
 *  - Errors thrown by a port are mapped by a whitelist of `error.code` values; `message`, `stack`,
 *    credentials and unknown error codes are never sent to the client (`500 AGENT_LINK_FAILED`).
 *  - A port result that does not match the contract becomes `500 AGENT_LINK_BAD_RESPONSE`.
 *  - `LinkBinding` values are always reduced to the base shared fields; internal verification rows
 *    (verification, lastVerifiedAt, revokedAt, ...) never leave this module.
 */
import type { CallAttributionOptions } from "../../domain/engine.ts";
import type {
  LinkApp,
  LinkBinding,
  LinkCapabilities,
  LinkDiscovery,
  LinkEvidence,
  LinkMode,
  LinkScope,
  LinkTarget,
  LinkTier,
  LinkTurn,
} from "../../shared/agent-link.ts";
import type { RouteContext } from "../route-helpers.ts";
import { SESSION_BRIDGE_MCP_NAME } from "../session-bridge-metadata.ts";

/** Subpath below `/superfish/api` (the full wire prefix is `/superfish/api/agent-links`). */
export const AGENT_LINKS_ROUTE_PREFIX = "/agent-links";

const LINK_APPS = ["dsh", "chatgpt", "codex", "antigravity", "workbuddy", "zcode"] as const;
const LINK_TIERS = ["sidebar", "background", "task", "connector"] as const;
const LINK_MODES = ["self", "command", "direct"] as const;
const LINK_EVIDENCE = ["available", "unsupported", "unknown", "offline", "auth", "setup"] as const;

const MAX_IDENTIFIER_LENGTH = 128;
const MAX_PROFILE_ID_LENGTH = 256;
const MAX_PATH_LENGTH = 1024;
const MAX_TITLE_LENGTH = 512;
const MAX_QUERY_LENGTH = 256;
const MAX_MODEL_LENGTH = 256;
const MAX_NATIVE_ID_LENGTH = 256;
const MAX_OUTPUT_ID_LENGTH = 512;
const MAX_OUTPUT_SCOPE_LENGTH = 4096;
const MAX_OUTPUT_TEXT_LENGTH = 8192;
/** Upper bound for the recursive duplicate-key scan; real wire bodies are shallow. */
const MAX_JSON_DUPLICATE_SCAN_DEPTH = 128;

const IDENTIFIER_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/;
const WINDOWS_INVALID_SEGMENT_CHARS_RE = /[<>:"|?*]/;
const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/** Segment names that indicate credential stores, private keys or browser session data. */
const CREDENTIAL_SEGMENTS: ReadonlySet<string> = new Set([
  ".ssh",
  ".aws",
  ".azure",
  ".gnupg",
  ".gpg",
  ".kube",
  ".docker",
  ".password-store",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".git-credentials",
  ".vault-token",
  ".git",
  "credentials",
  "credential",
  "keychains",
  "keyrings",
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  "login data",
  "login data for account",
  "cookies",
  "logins.json",
  "key3.db",
  "key4.db",
  "cookies.sqlite",
  "secrets",
  "private-keys",
  "private_keys",
]);
const CREDENTIAL_EXTENSIONS: ReadonlySet<string> = new Set([
  ".pem",
  ".key",
  ".pfx",
  ".p12",
  ".kdbx",
  ".ovpn",
  ".ppk",
  ".jks",
  ".keystore",
  ".gpg",
  ".asc",
]);

/* ── Contract types mirrored from `src/client/agent-link/api.ts` (the routes tree has no client file) ── */

export interface LinkDevice {
  readonly deviceId: string;
  readonly label: string;
  readonly online: boolean;
  readonly onlineState?: "unverified" | "online" | "offline";
}

export type LinkEntry = LinkDiscovery & {
  readonly capabilities: LinkCapabilities;
  readonly scope: LinkScope | null;
  readonly recommended: LinkTier | null;
};

export interface LinkCatalog {
  readonly devices: readonly LinkDevice[];
  readonly entries: readonly LinkEntry[];
  readonly directReady: boolean;
  readonly commandReady: boolean;
}

export interface LinkBindingResult {
  readonly binding: LinkBinding | null;
}

export interface LinkBindResult {
  readonly binding: LinkBinding;
}

export interface LinkTargetList {
  readonly targets: readonly LinkTarget[];
  readonly complete: boolean;
}

export interface LinkObserveResult {
  readonly turns: readonly LinkTurn[];
}

export interface LinkCatalogInput {
  readonly deviceId: string;
  readonly sessionUid?: string;
}

export interface LinkProbeInput {
  readonly deviceId: string;
  readonly app?: LinkApp;
  readonly executable?: string;
  readonly dataDir?: string;
}

/** Probe may carry an optional sessionUid so an editor can probe explicitly for its own session. */
export type LinkProbeRouteInput = LinkProbeInput & { readonly sessionUid?: string };

export interface LinkBindingQuery {
  readonly sessionUid: string;
}

export interface LinkTargetQuery {
  readonly sessionUid: string;
  readonly deviceId: string;
  readonly app: LinkApp;
  readonly query: string;
}

export interface LinkBindInput {
  readonly sessionUid: string;
  readonly expectedGeneration: number | null;
  readonly deviceId: string;
  readonly app: LinkApp;
  readonly profileId: string;
  readonly workspace: string;
  readonly nativeId: string | null;
  readonly title: string;
  readonly tier: LinkTier;
  readonly mode: LinkMode;
  readonly model?: string;
  readonly keepContext: boolean;
}

export interface LinkGenerationInput {
  readonly sessionUid: string;
  readonly expectedGeneration: number;
}

export interface LinkWorkbuddyPairingInput {
  readonly sessionUid: string;
}

/**
 * Owner-only WorkBuddy connector pairing response: the one-time code, the exact MCP launch args
 * and the pure two-step onboarding texts (config snippet + prompts) generated by the host.
 */
export interface LinkWorkbuddyPairing {
  readonly code: string;
  readonly expiresAt: number;
  readonly command: string;
  readonly args: readonly string[];
  readonly root: string;
  readonly workspace: string;
  /** WorkBuddy user-level mcp.json content for `superfish-link` only; NEVER contains the code. */
  readonly mcpJson: string;
  /** Full path of WorkBuddy's user-level config `<home>/.workbuddy/mcp.json` (no leading dot). */
  readonly mcpConfigPath: string;
  /** Step-1 prompt for an existing WorkBuddy session; embeds `pairRunPrompt` verbatim. */
  readonly setupPrompt: string;
  /** Step-2 prompt for the trusted new session; carries the one-time code and the claim loop. */
  readonly pairRunPrompt: string;
  /** Recovery prompt for paired-but-idle sessions; must NEVER contain the one-time code. */
  readonly reconnectPrompt: string;
}

/* ── Opt-in MCP self-config session bridge (Antigravity / ZCode only) ────────────────────────── */

export type LinkSessionBridgeApp = "antigravity" | "zcode";

export interface LinkSessionBridgeGuideInput {
  readonly sessionUid: string;
  readonly app: LinkSessionBridgeApp;
  readonly deviceId: string;
}

export interface LinkSessionBridgeStatusInput {
  readonly sessionUid: string;
  readonly app: LinkSessionBridgeApp;
  readonly deviceId: string;
}

export interface LinkSessionBridgeSendInput {
  readonly sessionUid: string;
  readonly app: LinkSessionBridgeApp;
  readonly deviceId: string;
  readonly requestId: string;
  readonly text: string;
}

export interface LinkSessionBridgeResetInput {
  readonly sessionUid: string;
  readonly app: LinkSessionBridgeApp;
  readonly deviceId: string;
}

/**
 * Owner-only guide for the opt-in "let the current session configure its own local stdio MCP"
 * fallback. `mcpJson` and launch args never contain the one-time `code`; `resumePrompt` never
 * contains the code either. Exactly 14 fields are returned on the wire.
 */
export interface LinkSessionBridgeGuide {
  readonly app: LinkSessionBridgeApp;
  readonly workspace: string;
  readonly mcpName: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly mcpConfigPath: string;
  readonly uiEntry: string;
  readonly activationNote: string;
  readonly mcpJson: string;
  readonly code: string;
  readonly expiresAt: number;
  readonly setupPrompt: string;
  readonly pairRunPrompt: string;
  readonly resumePrompt: string;
}

export type LinkSessionBridgeState = "unpaired" | "paired-idle" | "online";

export interface LinkSessionBridgeStatus {
  readonly app: LinkSessionBridgeApp;
  readonly workspace: string;
  readonly state: LinkSessionBridgeState;
  readonly detail: string;
}

export type LinkSessionBridgeSendStatus = "completed" | "rejected" | "uncertain" | "timeout";

export interface LinkSessionBridgeSendResult {
  readonly status: LinkSessionBridgeSendStatus;
  readonly reply?: string;
  readonly reason?: string;
}

export interface LinkSessionBridgeResetResult {
  readonly app: LinkSessionBridgeApp;
  readonly reset: true;
}

/**
 * Host-wired services behind the eight HTTP endpoints. Every method receives one validated input
 * object and the host-derived attribution (never caller-supplied evidence); it may return the
 * contract `data` synchronously or as a Promise. A missing method answers `503
 * AGENT_LINK_UNAVAILABLE`. Throwing an object with a known `code` (the core `AgentLinkErrorCode`
 * vocabulary) is mapped to the safe errors documented at the top of this file.
 */
export interface AgentLinkRoutePorts {
  readonly catalog?: (
    input: LinkCatalogInput,
    attribution?: CallAttributionOptions,
  ) => LinkCatalog | Promise<LinkCatalog>;
  readonly probe?: (
    input: LinkProbeRouteInput,
    attribution?: CallAttributionOptions,
  ) => LinkCatalog | Promise<LinkCatalog>;
  readonly binding?: (
    input: LinkBindingQuery,
    attribution?: CallAttributionOptions,
  ) => LinkBindingResult | Promise<LinkBindingResult>;
  readonly targets?: (
    input: LinkTargetQuery,
    attribution?: CallAttributionOptions,
  ) => LinkTargetList | Promise<LinkTargetList>;
  readonly bind?: (
    input: LinkBindInput,
    attribution?: CallAttributionOptions,
  ) => LinkBindResult | Promise<LinkBindResult>;
  readonly unbind?: (
    input: LinkGenerationInput,
    attribution?: CallAttributionOptions,
  ) => LinkBindingResult | Promise<LinkBindingResult>;
  readonly clear?: (
    input: LinkGenerationInput,
    attribution?: CallAttributionOptions,
  ) => LinkBindingResult | Promise<LinkBindingResult>;
  readonly observe?: (
    input: LinkGenerationInput,
    attribution?: CallAttributionOptions,
  ) => LinkObserveResult | Promise<LinkObserveResult>;
  /**
   * Owner-only WorkBuddy local-connector pairing. Host-trusted setup (real source session,
   * canonical workspace, bundled stdio MCP script) runs before a one-time code is issued; the
   * returned object is strictly whitelisted by the routes layer.
   */
  readonly workbuddyPairing?: (
    input: LinkWorkbuddyPairingInput,
    attribution?: CallAttributionOptions,
  ) => LinkWorkbuddyPairing | Promise<LinkWorkbuddyPairing>;
  /** Owner-only session bridge: generate/rotate the one-time code and 14-field guide. */
  readonly sessionBridgeGuide?: (
    input: LinkSessionBridgeGuideInput,
    attribution?: CallAttributionOptions,
  ) => LinkSessionBridgeGuide | Promise<LinkSessionBridgeGuide>;
  /** Owner-only explicit status check; the only call that advances pairing acceptance. */
  readonly sessionBridgeStatus?: (
    input: LinkSessionBridgeStatusInput,
    attribution?: CallAttributionOptions,
  ) => LinkSessionBridgeStatus | Promise<LinkSessionBridgeStatus>;
  /** Owner-only task send; one task at a time, real signed reply only, never replyToken. */
  readonly sessionBridgeSend?: (
    input: LinkSessionBridgeSendInput,
    attribution?: CallAttributionOptions,
  ) => LinkSessionBridgeSendResult | Promise<LinkSessionBridgeSendResult>;
  /** Owner-only explicit recovery: clear the lane's pair/invite/waiting state. */
  readonly sessionBridgeReset?: (
    input: LinkSessionBridgeResetInput,
    attribution?: CallAttributionOptions,
  ) => LinkSessionBridgeResetResult | Promise<LinkSessionBridgeResetResult>;
  /**
   * Isolated-host bridge endpoint. Mounted only when the host explicitly configured a bridge
   * token (never by default), so `/agent-links/bridge-rpc` keeps the owner-first 403/404
   * behaviour for every unconfigured host.
   */
  readonly bridgeRpc?: (input: {
    readonly body: unknown;
    readonly headers: Record<string, string>;
  }) => unknown | Promise<unknown>;
}

/* ── Internal error taxonomy ─────────────────────────────────────────────────────────────────── */

type AgentLinkInputErrorCode =
  | "AGENT_LINK_INVALID_INPUT"
  | "AGENT_LINK_UNKNOWN_FIELD"
  | "AGENT_LINK_DUPLICATE_FIELD";

class AgentLinkInputError extends Error {
  readonly code: AgentLinkInputErrorCode;

  constructor(code: AgentLinkInputErrorCode, message: string) {
    super(message);
    this.name = "AgentLinkInputError";
    this.code = code;
  }
}

/** Port output did not match the wire contract; the public message stays generic. */
class AgentLinkOutputError extends Error {
  constructor() {
    super("AGENT_LINK_BAD_RESPONSE");
    this.name = "AgentLinkOutputError";
  }
}

interface PortFailure {
  readonly status: number;
  readonly code: string;
  readonly message: string;
}

/** Safe mapping for codes thrown by the core AgentLinkService (`AgentLinkErrorCode`). */
const PORT_FAILURES: ReadonlyMap<string, PortFailure> = new Map(Object.entries({
  INVALID_INPUT: { status: 400, code: "AGENT_LINK_INVALID_INPUT", message: "请求参数不符合要求。" },
  LOOPBACK: { status: 400, code: "AGENT_LINK_INVALID_INPUT", message: "不能将当前会话绑定为自身的外部目标。" },
  UNAUTHORIZED: { status: 403, code: "AGENT_LINK_FORBIDDEN", message: "当前操作未获授权。" },
  STALE_BINDING: { status: 409, code: "AGENT_LINK_STALE_BINDING", message: "绑定已发生变化，请刷新后重试。" },
  ALREADY_BOUND: { status: 409, code: "AGENT_LINK_CONFLICT", message: "当前会话已存在绑定，请刷新后重试。" },
  TARGET_CLAIMED: { status: 409, code: "AGENT_LINK_CONFLICT", message: "该目标已被其他会话占用，请重新选择。" },
  TIER_NOT_AVAILABLE: { status: 409, code: "AGENT_LINK_UNSUPPORTED", message: "当前目标不支持所选的接入方式。" },
  MODEL_UNAVAILABLE: { status: 409, code: "AGENT_LINK_UNSUPPORTED", message: "当前目标不支持所选模型。" },
  CREATE_UNSUPPORTED: { status: 409, code: "AGENT_LINK_UNSUPPORTED", message: "当前目标不支持新建会话。" },
  TARGET_DELETED: { status: 409, code: "AGENT_LINK_TARGET_STATE", message: "目标会话已删除。" },
  TARGET_ARCHIVED: { status: 409, code: "AGENT_LINK_TARGET_STATE", message: "目标会话已归档。" },
  TARGET_BUSY: { status: 409, code: "AGENT_LINK_TARGET_STATE", message: "目标会话正忙，请稍后再试。" },
  TARGET_AUTH: { status: 409, code: "AGENT_LINK_TARGET_STATE", message: "目标应用需要登录。" },
  TARGET_OFFLINE: { status: 409, code: "AGENT_LINK_TARGET_STATE", message: "目标当前离线。" },
  TARGET_MISMATCH: { status: 409, code: "AGENT_LINK_TARGET_STATE", message: "目标身份与所选范围不一致。" },
  TARGET_UNKNOWN: { status: 409, code: "AGENT_LINK_TARGET_STATE", message: "暂时无法核实目标状态。" },
  TARGET_UNSUPPORTED: { status: 409, code: "AGENT_LINK_TARGET_STATE", message: "目标暂不支持此操作。" },
  NOT_BOUND: { status: 409, code: "AGENT_LINK_NOT_BOUND", message: "当前会话尚未绑定外部目标。" },
  NOT_MIGRATED: { status: 503, code: "AGENT_LINK_UNAVAILABLE", message: "智能体接入服务暂不可用。" },
  UNSUPPORTED: { status: 409, code: "AGENT_LINK_UNSUPPORTED", message: "当前目标不支持此操作。" },
  UNAVAILABLE: { status: 503, code: "AGENT_LINK_UNAVAILABLE", message: "智能体接入服务暂不可用。" },
  DRIVER_UNAVAILABLE: { status: 503, code: "AGENT_LINK_UNAVAILABLE", message: "目标应用暂不可用或尚未配置可信驱动。" },
  DRIVER_INVALID: { status: 503, code: "AGENT_LINK_UNAVAILABLE", message: "智能体接入服务暂不可用。" },
  DRIVER_CONFLICT: { status: 503, code: "AGENT_LINK_UNAVAILABLE", message: "智能体接入服务暂不可用。" },
  DRIVER_SCOPE_MISMATCH: { status: 503, code: "AGENT_LINK_UNAVAILABLE", message: "智能体接入服务暂不可用。" },
}));

/* ── Route table ────────────────────────────────────────────────────────────────────────────── */

type AgentLinkEndpoint =
  | "catalog"
  | "probe"
  | "binding"
  | "targets"
  | "bind"
  | "unbind"
  | "clear"
  | "observe"
  | "workbuddy-pairing"
  | "session-bridge-guide"
  | "session-bridge-status"
  | "session-bridge-send"
  | "session-bridge-reset";
type RouteMethod = "GET" | "POST";

const ENDPOINT_METHODS: Readonly<Record<AgentLinkEndpoint, RouteMethod>> = {
  catalog: "GET",
  probe: "POST",
  binding: "GET",
  targets: "POST",
  bind: "POST",
  unbind: "POST",
  clear: "POST",
  observe: "POST",
  "workbuddy-pairing": "POST",
  "session-bridge-guide": "POST",
  "session-bridge-status": "POST",
  "session-bridge-send": "POST",
  "session-bridge-reset": "POST",
};

const ENDPOINTS: ReadonlyMap<string, AgentLinkEndpoint> = new Map<string, AgentLinkEndpoint>([
  [`${AGENT_LINKS_ROUTE_PREFIX}/catalog`, "catalog"],
  [`${AGENT_LINKS_ROUTE_PREFIX}/probe`, "probe"],
  [`${AGENT_LINKS_ROUTE_PREFIX}/binding`, "binding"],
  [`${AGENT_LINKS_ROUTE_PREFIX}/targets`, "targets"],
  [`${AGENT_LINKS_ROUTE_PREFIX}/bind`, "bind"],
  [`${AGENT_LINKS_ROUTE_PREFIX}/unbind`, "unbind"],
  [`${AGENT_LINKS_ROUTE_PREFIX}/clear`, "clear"],
  [`${AGENT_LINKS_ROUTE_PREFIX}/observe`, "observe"],
  [`${AGENT_LINKS_ROUTE_PREFIX}/workbuddy-pairing`, "workbuddy-pairing"],
  [`${AGENT_LINKS_ROUTE_PREFIX}/session-bridge-guide`, "session-bridge-guide"],
  [`${AGENT_LINKS_ROUTE_PREFIX}/session-bridge-status`, "session-bridge-status"],
  [`${AGENT_LINKS_ROUTE_PREFIX}/session-bridge-send`, "session-bridge-send"],
  [`${AGENT_LINKS_ROUTE_PREFIX}/session-bridge-reset`, "session-bridge-reset"],
]);

const CATALOG_QUERY_KEYS = ["deviceId", "sessionUid"] as const;
const BINDING_QUERY_KEYS = ["sessionUid"] as const;
const PROBE_BODY_KEYS = ["deviceId", "app", "executable", "dataDir", "sessionUid"] as const;
const TARGETS_BODY_KEYS = ["sessionUid", "deviceId", "app", "query"] as const;
const BIND_BODY_KEYS = [
  "sessionUid",
  "expectedGeneration",
  "deviceId",
  "app",
  "profileId",
  "workspace",
  "nativeId",
  "title",
  "tier",
  "mode",
  "model",
  "keepContext",
] as const;
const GENERATION_BODY_KEYS = ["sessionUid", "expectedGeneration"] as const;
const WORKBUDDY_PAIRING_BODY_KEYS = ["sessionUid"] as const;
const SESSION_BRIDGE_BODY_KEYS = ["sessionUid", "app", "deviceId"] as const;
const SESSION_BRIDGE_SEND_BODY_KEYS = ["sessionUid", "app", "deviceId", "requestId", "text"] as const;
const BRIDGE_RPC_BODY_KEYS = ["op", "scope", "query", "nativeId", "title", "requestId", "model", "input", "workspace"] as const;
const BRIDGE_RPC_PATH = `${AGENT_LINKS_ROUTE_PREFIX}/bridge-rpc`;

/* ── Entry point ────────────────────────────────────────────────────────────────────────────── */

export async function tryHandleAgentLinkRoutes(
  rctx: RouteContext,
  ports?: AgentLinkRoutePorts,
): Promise<boolean> {
  const { method, subpath } = rctx;
  if (subpath !== AGENT_LINKS_ROUTE_PREFIX && !subpath.startsWith(`${AGENT_LINKS_ROUTE_PREFIX}/`)) {
    return false;
  }

  // Explicitly configured isolated-host bridge endpoint: bearer-token auth lives in the host
  // port, not in the owner gate. When the port is absent the original owner-first flow runs.
  if (subpath === BRIDGE_RPC_PATH && typeof ports?.bridgeRpc === "function") {
    return handleBridgeRpc(rctx, ports.bridgeRpc);
  }

  // Owner gate is deliberately first: every /agent-links path, known or not, malformed or not.
  if (!rctx.requireOwner()) return true;

  const endpoint = ENDPOINTS.get(subpath);
  if (endpoint === undefined) {
    return replyError(rctx, 404, "AGENT_LINK_NOT_FOUND", "未知的智能体接入接口。");
  }
  if (method !== ENDPOINT_METHODS[endpoint]) {
    return replyError(rctx, 405, "AGENT_LINK_METHOD_NOT_ALLOWED", "该接口不支持此请求方法。");
  }
  if (ports === undefined || ports === null || typeof ports !== "object") {
    return replyUnavailable(rctx);
  }
  const service = ports;

  try {
    const attribution = rctx.panelAttribution(rctx.isOwner, "owner");
    // POST endpoints take their input from the JSON body only; identity/evidence cannot ride in a URL.
    if (ENDPOINT_METHODS[endpoint] === "POST") readQuery(rctx.sp, []);
    switch (endpoint) {
      case "catalog": {
        const port = service.catalog;
        if (typeof port !== "function") return replyUnavailable(rctx);
        const input = parseCatalogQuery(rctx.sp);
        const data = pickCatalog(await port.call(service, input, attribution));
        return replyOk(rctx, data);
      }
      case "probe": {
        const port = service.probe;
        if (typeof port !== "function") return replyUnavailable(rctx);
        const read = await readCheckedBody(rctx, PROBE_BODY_KEYS);
        if (!read.ok) return true;
        const input = parseProbeBody(read.body);
        const data = pickCatalog(await port.call(service, input, attribution));
        return replyOk(rctx, data);
      }
      case "binding": {
        const port = service.binding;
        if (typeof port !== "function") return replyUnavailable(rctx);
        const input = parseBindingQuery(rctx.sp);
        const data = pickBindingResult(await port.call(service, input, attribution));
        return replyOk(rctx, data);
      }
      case "targets": {
        const port = service.targets;
        if (typeof port !== "function") return replyUnavailable(rctx);
        const read = await readCheckedBody(rctx, TARGETS_BODY_KEYS);
        if (!read.ok) return true;
        const input = parseTargetsBody(read.body);
        const data = pickTargetList(await port.call(service, input, attribution));
        return replyOk(rctx, data);
      }
      case "bind": {
        const port = service.bind;
        if (typeof port !== "function") return replyUnavailable(rctx);
        const read = await readCheckedBody(rctx, BIND_BODY_KEYS);
        if (!read.ok) return true;
        if (read.body.mode === "self") {
          // Returning to the local session is an unbind. The self branch never parses target
          // fields and requires an explicit numeric generation before touching any port.
          const unbindPort = service.unbind;
          if (typeof unbindPort !== "function") return replyUnavailable(rctx);
          const input = parseGenerationBody(read.body);
          return replyOk(rctx, pickBindingResult(await unbindPort.call(service, input, attribution)));
        }
        const input = parseBindBody(read.body);
        const data = pickBindResult(await port.call(service, input, attribution));
        return replyOk(rctx, data);
      }
      case "unbind": {
        const port = service.unbind;
        if (typeof port !== "function") return replyUnavailable(rctx);
        const read = await readCheckedBody(rctx, GENERATION_BODY_KEYS);
        if (!read.ok) return true;
        const input = parseGenerationBody(read.body);
        return replyOk(rctx, pickBindingResult(await port.call(service, input, attribution)));
      }
      case "clear": {
        const port = service.clear;
        if (typeof port !== "function") return replyUnavailable(rctx);
        const read = await readCheckedBody(rctx, GENERATION_BODY_KEYS);
        if (!read.ok) return true;
        const input = parseGenerationBody(read.body);
        return replyOk(rctx, pickBindingResult(await port.call(service, input, attribution)));
      }
      case "observe": {
        const port = service.observe;
        if (typeof port !== "function") return replyUnavailable(rctx);
        const read = await readCheckedBody(rctx, GENERATION_BODY_KEYS);
        if (!read.ok) return true;
        const input = parseGenerationBody(read.body);
        return replyOk(rctx, pickObserveResult(await port.call(service, input, attribution)));
      }
      case "workbuddy-pairing": {
        const port = service.workbuddyPairing;
        if (typeof port !== "function") return replyUnavailable(rctx);
        const read = await readCheckedBody(rctx, WORKBUDDY_PAIRING_BODY_KEYS);
        if (!read.ok) return true;
        const input = parseWorkbuddyPairingBody(read.body);
        const data = pickWorkbuddyPairing(await port.call(service, input, attribution));
        return replyOk(rctx, data);
      }
      case "session-bridge-guide": {
        const port = service.sessionBridgeGuide;
        if (typeof port !== "function") return replyUnavailable(rctx);
        const read = await readCheckedBody(rctx, SESSION_BRIDGE_BODY_KEYS);
        if (!read.ok) return true;
        const input = parseSessionBridgeGuideBody(read.body);
        const remote = replySessionBridgeRemoteDevice(rctx, input.deviceId);
        if (remote !== null) return remote;
        const data = pickSessionBridgeGuide(await port.call(service, input, attribution), input.app);
        return replyOk(rctx, data);
      }
      case "session-bridge-status": {
        const port = service.sessionBridgeStatus;
        if (typeof port !== "function") return replyUnavailable(rctx);
        const read = await readCheckedBody(rctx, SESSION_BRIDGE_BODY_KEYS);
        if (!read.ok) return true;
        const input = parseSessionBridgeGuideBody(read.body);
        const remote = replySessionBridgeRemoteDevice(rctx, input.deviceId);
        if (remote !== null) return remote;
        const data = pickSessionBridgeStatus(await port.call(service, input, attribution), input.app);
        return replyOk(rctx, data);
      }
      case "session-bridge-send": {
        const port = service.sessionBridgeSend;
        if (typeof port !== "function") return replyUnavailable(rctx);
        const read = await readCheckedBody(rctx, SESSION_BRIDGE_SEND_BODY_KEYS);
        if (!read.ok) return true;
        const input = parseSessionBridgeSendBody(read.body);
        const remote = replySessionBridgeRemoteDevice(rctx, input.deviceId);
        if (remote !== null) return remote;
        const data = pickSessionBridgeSendResult(await port.call(service, input, attribution));
        return replyOk(rctx, data);
      }
      case "session-bridge-reset": {
        const port = service.sessionBridgeReset;
        if (typeof port !== "function") return replyUnavailable(rctx);
        const read = await readCheckedBody(rctx, SESSION_BRIDGE_BODY_KEYS);
        if (!read.ok) return true;
        const input = parseSessionBridgeGuideBody(read.body);
        const remote = replySessionBridgeRemoteDevice(rctx, input.deviceId);
        if (remote !== null) return remote;
        const data = pickSessionBridgeReset(await port.call(service, input, attribution), input.app);
        return replyOk(rctx, data);
      }
    }
  } catch (error) {
    if (error instanceof AgentLinkInputError) {
      return replyError(rctx, 400, error.code, error.message);
    }
    if (error instanceof AgentLinkOutputError) {
      return replyError(rctx, 500, "AGENT_LINK_BAD_RESPONSE", "智能体接入服务返回了无法识别的结果。");
    }
    return replyPortFailure(rctx, error);
  }
}

async function handleBridgeRpc(
  rctx: RouteContext,
  port: NonNullable<AgentLinkRoutePorts["bridgeRpc"]>,
): Promise<true> {
  if (rctx.method !== "POST") {
    return replyError(rctx, 405, "AGENT_LINK_METHOD_NOT_ALLOWED", "该接口不支持此请求方法。");
  }
  try {
    readQuery(rctx.sp, []);
    const read = await readCheckedBody(rctx, BRIDGE_RPC_BODY_KEYS);
    if (!read.ok) return true;
    const headers: Record<string, string> = {};
    const reqRaw = (rctx as unknown as { readonly req?: unknown }).req;
    if (isRecord(reqRaw) && isRecord(reqRaw.headers)) {
      for (const [key, value] of Object.entries(reqRaw.headers)) {
        if (typeof value === "string") headers[key.toLowerCase()] = value;
        else if (Array.isArray(value)) {
          headers[key.toLowerCase()] = value.filter((item) => typeof item === "string").join(", ");
        }
      }
    }
    const data = await port({ body: read.body, headers });
    return replyOk(rctx, data);
  } catch (error) {
    if (error instanceof AgentLinkInputError) {
      return replyError(rctx, 400, error.code, error.message);
    }
    let code = "";
    if (typeof error === "object" && error !== null) {
      try {
        const raw = (error as { readonly code?: unknown }).code;
        if (typeof raw === "string") code = raw.trim().toUpperCase();
      } catch {
        code = "";
      }
    }
    if (code === "UNAUTHORIZED" || code === "AUTH") {
      return replyError(rctx, 401, "AGENT_LINK_UNAUTHORIZED", "桥接鉴权未通过。");
    }
    if (code === "FORBIDDEN") {
      return replyError(rctx, 403, "AGENT_LINK_FORBIDDEN", "当前操作未获授权。");
    }
    return replyPortFailure(rctx, error);
  }
}

/* ── Replies ────────────────────────────────────────────────────────────────────────────────── */

function replyOk(rctx: RouteContext, data: unknown): true {
  rctx.sendJson(200, true, data, null);
  return true;
}

function replyError(rctx: RouteContext, status: number, code: string, message: string): true {
  rctx.sendJson(status, false, null, { code, message });
  return true;
}

function replyUnavailable(rctx: RouteContext): true {
  return replyError(rctx, 503, "AGENT_LINK_UNAVAILABLE", "智能体接入服务暂不可用。");
}

/**
 * The opt-in MCP self-config bridge can only ever run on this machine: it drives a local stdio
 * server and a local lane directory. Any remote device id is refused before a port is touched.
 */
function replySessionBridgeRemoteDevice(rctx: RouteContext, deviceId: string): true | null {
  if (deviceId === "local") return null;
  return replyError(rctx, 409, "AGENT_LINK_UNSUPPORTED", "本机桥接备选仅支持本机设备，不能对远端设备操作。");
}

function replyPortFailure(rctx: RouteContext, error: unknown): true {
  let code: string | null = null;
  if (typeof error === "object" && error !== null) {
    try {
      const raw = (error as { readonly code?: unknown }).code;
      if (typeof raw === "string") code = raw;
    } catch {
      code = null;
    }
  }
  const mapped = code === null ? undefined : PORT_FAILURES.get(code);
  if (mapped !== undefined) {
    return replyError(rctx, mapped.status, mapped.code, mapped.message);
  }
  return replyError(rctx, 500, "AGENT_LINK_FAILED", "智能体接入操作失败，请稍后重试。");
}

/* ── Query/body reading and duplicate-key detection ─────────────────────────────────────────── */

type CheckedBody =
  | { readonly ok: true; readonly body: Record<string, unknown> }
  | { readonly ok: false };

async function readCheckedBody(
  rctx: RouteContext,
  allowedKeys: readonly string[],
): Promise<CheckedBody> {
  const parsed = await rctx.readJsonBodyOrReply();
  if (!parsed) return { ok: false };
  if (!isRecord(parsed.body)) {
    throw new AgentLinkInputError("AGENT_LINK_INVALID_INPUT", "请求体必须是 JSON 对象。");
  }
  if (typeof parsed.rawText === "string") {
    let duplicate = false;
    try {
      duplicate = hasDuplicateJsonKeys(parsed.rawText);
    } catch (error) {
      // A bounded scan rejects deep nesting itself; this also turns any unexpected engine
      // stack overflow into the same client-input error instead of a 500 port failure.
      if (error instanceof RangeError) {
        throw new AgentLinkInputError("AGENT_LINK_INVALID_INPUT", "请求体嵌套层级超出限制。");
      }
      throw error;
    }
    if (duplicate) throw new AgentLinkInputError("AGENT_LINK_DUPLICATE_FIELD", "请求包含重复字段。");
  }
  assertOnlyKeys(parsed.body, allowedKeys);
  return { ok: true, body: parsed.body };
}

function readQuery(sp: URLSearchParams, allowedKeys: readonly string[]): URLSearchParams {
  const allowed: ReadonlySet<string> = new Set(allowedKeys);
  const seen: Set<string> = new Set();
  for (const key of sp.keys()) {
    if (!allowed.has(key)) {
      throw new AgentLinkInputError("AGENT_LINK_UNKNOWN_FIELD", "请求包含不支持的查询参数。");
    }
    if (seen.has(key)) {
      throw new AgentLinkInputError("AGENT_LINK_DUPLICATE_FIELD", "查询参数重复。");
    }
    seen.add(key);
  }
  return sp;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertOnlyKeys(record: Record<string, unknown>, allowedKeys: readonly string[]): void {
  const allowed: ReadonlySet<string> = new Set(allowedKeys);
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      throw new AgentLinkInputError("AGENT_LINK_UNKNOWN_FIELD", "请求包含不支持的字段。");
    }
  }
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function presentValue(record: Record<string, unknown>, key: string): unknown {
  return hasOwn(record, key) ? record[key] : undefined;
}

/**
 * Detects duplicate object keys in raw JSON text. `JSON.parse` keeps the last duplicate silently, so
 * this small scanner (strings/escapes/objects/arrays) runs before the parsed object is trusted.
 * Input is only scanned after JSON.parse succeeded; malformed text can never be accepted here.
 */
function hasDuplicateJsonKeys(rawText: string): boolean {
  let index = 0;
  const length = rawText.length;

  const skipWhitespace = (): void => {
    while (index < length) {
      const code = rawText.charCodeAt(index);
      if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) index += 1;
      else break;
    }
  };

  const parseString = (): string => {
    index += 1; // opening quote
    let out = "";
    while (index < length) {
      const ch = rawText[index]!;
      index += 1;
      if (ch === "\"") return out;
      if (ch !== "\\") {
        out += ch;
        continue;
      }
      const esc = rawText[index] ?? "";
      index += 1;
      switch (esc) {
        case "\"": out += "\""; break;
        case "\\": out += "\\"; break;
        case "/": out += "/"; break;
        case "b": out += "\b"; break;
        case "f": out += "\f"; break;
        case "n": out += "\n"; break;
        case "r": out += "\r"; break;
        case "t": out += "\t"; break;
        case "u": {
          const hex = rawText.slice(index, index + 4);
          index += 4;
          out += String.fromCharCode(Number.parseInt(hex, 16));
          break;
        }
        default:
          out += esc;
          break;
      }
    }
    return out;
  };

  const parseValue = (depth: number): boolean => {
    if (depth > MAX_JSON_DUPLICATE_SCAN_DEPTH) {
      throw new AgentLinkInputError("AGENT_LINK_INVALID_INPUT", "请求体嵌套层级超出限制。");
    }
    skipWhitespace();
    const ch = rawText[index];
    if (ch === "{") {
      index += 1;
      skipWhitespace();
      const keys: Set<string> = new Set();
      if (rawText[index] === "}") {
        index += 1;
        return false;
      }
      while (index < length) {
        skipWhitespace();
        if (rawText[index] !== "\"") return false;
        const key = parseString();
        if (keys.has(key)) return true;
        keys.add(key);
        skipWhitespace();
        if (rawText[index] !== ":") return false;
        index += 1;
        if (parseValue(depth + 1)) return true;
        skipWhitespace();
        const sep = rawText[index];
        if (sep === ",") {
          index += 1;
          continue;
        }
        if (sep === "}") {
          index += 1;
          return false;
        }
        return false;
      }
      return false;
    }
    if (ch === "[") {
      index += 1;
      skipWhitespace();
      if (rawText[index] === "]") {
        index += 1;
        return false;
      }
      while (index < length) {
        if (parseValue(depth + 1)) return true;
        skipWhitespace();
        const sep = rawText[index];
        if (sep === ",") {
          index += 1;
          continue;
        }
        if (sep === "]") {
          index += 1;
          return false;
        }
        return false;
      }
      return false;
    }
    if (ch === "\"") {
      parseString();
      return false;
    }
    const start = index;
    while (index < length) {
      const c = rawText[index]!;
      if (c === "," || c === "}" || c === "]" || c === " " || c === "\t" || c === "\n" || c === "\r") break;
      index += 1;
    }
    if (index === start) index += 1; // defensive: never stall on malformed text
    return false;
  };

  return parseValue(0);
}

/* ── Input parsers ──────────────────────────────────────────────────────────────────────────── */

function invalidInput(field: string): AgentLinkInputError {
  return new AgentLinkInputError("AGENT_LINK_INVALID_INPUT", `参数 ${field} 不合法。`);
}

function readIdentifier(value: unknown, field: string): string {
  if (typeof value !== "string" || !IDENTIFIER_RE.test(value)) throw invalidInput(field);
  return value;
}

function readOptionalIdentifier(record: Record<string, unknown>, field: string): string | undefined {
  const raw = presentValue(record, field);
  if (raw === undefined) return undefined;
  return readIdentifier(raw, field);
}

function readRequiredIdentifier(record: Record<string, unknown>, field: string): string {
  return readIdentifier(record[field], field);
}

function readProfileId(value: unknown): string {
  if (
    typeof value !== "string"
    || value.length === 0
    || value.length > MAX_PROFILE_ID_LENGTH
    || CONTROL_CHARS_RE.test(value)
    || value.trim() !== value
  ) {
    throw invalidInput("profileId");
  }
  return value;
}

function readTitle(value: unknown): string {
  if (typeof value !== "string" || value.length > MAX_TITLE_LENGTH || CONTROL_CHARS_RE.test(value)) {
    throw invalidInput("title");
  }
  return value;
}

function readQueryText(value: unknown): string {
  if (typeof value !== "string" || value.length > MAX_QUERY_LENGTH || CONTROL_CHARS_RE.test(value)) {
    throw invalidInput("query");
  }
  return value;
}

function readNativeId(value: unknown): string | null {
  if (value === null) return null;
  if (
    typeof value !== "string"
    || value.length === 0
    || value.length > MAX_NATIVE_ID_LENGTH
    || value.trim() !== value
    || CONTROL_CHARS_RE.test(value)
  ) {
    throw invalidInput("nativeId");
  }
  return value;
}

function readOptionalModel(record: Record<string, unknown>): string | undefined {
  const raw = presentValue(record, "model");
  if (raw === undefined) return undefined;
  if (
    typeof raw !== "string"
    || raw.length === 0
    || raw.length > MAX_MODEL_LENGTH
    || raw.trim() !== raw
    || CONTROL_CHARS_RE.test(raw)
  ) {
    throw invalidInput("model");
  }
  return raw;
}

function readGeneration(value: unknown, allowNull: true): number | null;
function readGeneration(value: unknown, allowNull: false): number;
function readGeneration(value: unknown, allowNull: boolean): number | null {
  if (value === null) {
    if (allowNull) return null;
    throw invalidInput("expectedGeneration");
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw invalidInput("expectedGeneration");
  }
  return value;
}

function readBoolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") throw invalidInput(field);
  return value;
}

function readApp(value: unknown): LinkApp {
  if (typeof value !== "string" || !(LINK_APPS as readonly string[]).includes(value)) {
    throw invalidInput("app");
  }
  return value as LinkApp;
}

function readOptionalApp(record: Record<string, unknown>): LinkApp | undefined {
  const raw = presentValue(record, "app");
  if (raw === undefined) return undefined;
  return readApp(raw);
}

function readTier(value: unknown): LinkTier {
  if (typeof value !== "string" || !(LINK_TIERS as readonly string[]).includes(value)) {
    throw invalidInput("tier");
  }
  return value as LinkTier;
}

function readMode(value: unknown): LinkMode {
  if (typeof value !== "string" || !(LINK_MODES as readonly string[]).includes(value)) {
    throw invalidInput("mode");
  }
  return value as LinkMode;
}

/**
 * Native absolute local path check. Windows: drive-absolute only, no UNC/device/namespace,
 * no ADS/relative segments/reserved device names/control characters and no credential stores.
 * POSIX: `/`-absolute only, no `//`, no backslashes, no `.`/`..`/empty segments.
 */
export function isAgentLinkLocalPath(raw: string, platform: string = process.platform): boolean {
  if (typeof raw !== "string") return false;
  if (raw.length === 0 || raw.length > MAX_PATH_LENGTH) return false;
  if (CONTROL_CHARS_RE.test(raw)) return false;
  return platform === "win32" ? isWindowsLocalPath(raw) : isPosixLocalPath(raw);
}

function isWindowsLocalPath(raw: string): boolean {
  if (!/^[A-Za-z]:[\\/]/.test(raw)) return false;
  const rest = raw.slice(3);
  if (rest === "") return true; // drive root such as `I:\`
  let body = rest;
  if (body.endsWith("\\") || body.endsWith("/")) body = body.slice(0, -1);
  if (body === "") return false; // `C:\\` or `C://`
  const segments = body.split(/[\\/]/);
  for (const segment of segments) {
    if (segment.length === 0) return false; // empty middle segment
    if (segment === "." || segment === "..") return false;
    if (WINDOWS_INVALID_SEGMENT_CHARS_RE.test(segment)) return false; // includes ADS `:`
    if (segment.trim() !== segment) return false; // leading/trailing space
    if (/[.]$/.test(segment)) return false; // trailing dot (Windows alias/device trick)
    if (WINDOWS_RESERVED_NAME_RE.test(segment)) return false;
    if (isCredentialSegment(segment)) return false;
  }
  return !hasCredentialSequence(segments);
}

function isPosixLocalPath(raw: string): boolean {
  if (!raw.startsWith("/") || raw.startsWith("//")) return false;
  if (raw.includes("\\")) return false;
  if (raw === "/") return true;
  let body = raw.slice(1);
  if (body.endsWith("/")) body = body.slice(0, -1);
  if (body === "") return false;
  const segments = body.split("/");
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === "..") return false;
    if (segment.trim() !== segment) return false;
    if (isCredentialSegment(segment)) return false;
  }
  return !hasCredentialSequence(segments);
}

function isCredentialSegment(segment: string): boolean {
  const lower = segment.toLowerCase();
  if (CREDENTIAL_SEGMENTS.has(lower)) return true;
  if (lower === ".env" || lower.startsWith(".env.")) return true;
  const dot = lower.lastIndexOf(".");
  if (dot > 0 && CREDENTIAL_EXTENSIONS.has(lower.slice(dot))) return true;
  return false;
}

function hasCredentialSequence(segments: readonly string[]): boolean {
  for (let i = 0; i < segments.length; i += 1) {
    const current = segments[i]!.toLowerCase();
    const next = i + 1 < segments.length ? segments[i + 1]!.toLowerCase() : "";
    if (current === ".config" && (next === "gcloud" || next === "gh")) return true;
  }
  return false;
}

function readLocalPath(value: unknown, field: string): string {
  if (typeof value !== "string" || !isAgentLinkLocalPath(value)) {
    throw new AgentLinkInputError("AGENT_LINK_INVALID_INPUT", `参数 ${field} 必须是合法的本机绝对路径。`);
  }
  return value;
}

function readOptionalLocalPath(record: Record<string, unknown>, field: string): string | undefined {
  const raw = presentValue(record, field);
  if (raw === undefined) return undefined;
  return readLocalPath(raw, field);
}

function readExecutable(value: unknown): string {
  if (typeof value !== "string" || !isAgentLinkLocalPath(value)) {
    throw new AgentLinkInputError("AGENT_LINK_INVALID_INPUT", "参数 executable 必须是合法的本机可执行文件路径。");
  }
  if (process.platform === "win32") {
    if (!/[^\\/]\.exe$/i.test(value)) {
      throw new AgentLinkInputError("AGENT_LINK_INVALID_INPUT", "参数 executable 必须是合法的本机可执行文件路径。");
    }
  } else if (value.endsWith("/")) {
    throw new AgentLinkInputError("AGENT_LINK_INVALID_INPUT", "参数 executable 必须是合法的本机可执行文件路径。");
  }
  return value;
}

function readOptionalExecutable(record: Record<string, unknown>): string | undefined {
  const raw = presentValue(record, "executable");
  if (raw === undefined) return undefined;
  return readExecutable(raw);
}

function parseCatalogQuery(sp: URLSearchParams): LinkCatalogInput {
  readQuery(sp, CATALOG_QUERY_KEYS);
  const deviceId = readIdentifier(sp.get("deviceId"), "deviceId");
  if (!sp.has("sessionUid")) return { deviceId };
  const sessionUid = readIdentifier(sp.get("sessionUid"), "sessionUid");
  return { deviceId, sessionUid };
}

function parseBindingQuery(sp: URLSearchParams): LinkBindingQuery {
  readQuery(sp, BINDING_QUERY_KEYS);
  return { sessionUid: readIdentifier(sp.get("sessionUid"), "sessionUid") };
}

function parseProbeBody(body: Record<string, unknown>): LinkProbeRouteInput {
  const deviceId = readRequiredIdentifier(body, "deviceId");
  const app = readOptionalApp(body);
  const executable = readOptionalExecutable(body);
  const dataDir = readOptionalLocalPath(body, "dataDir");
  const sessionUid = readOptionalIdentifier(body, "sessionUid");
  return {
    deviceId,
    ...(app !== undefined ? { app } : {}),
    ...(executable !== undefined ? { executable } : {}),
    ...(dataDir !== undefined ? { dataDir } : {}),
    ...(sessionUid !== undefined ? { sessionUid } : {}),
  };
}

function parseTargetsBody(body: Record<string, unknown>): LinkTargetQuery {
  return {
    sessionUid: readRequiredIdentifier(body, "sessionUid"),
    deviceId: readRequiredIdentifier(body, "deviceId"),
    app: readApp(body.app),
    query: readQueryText(body.query),
  };
}

function parseBindBody(body: Record<string, unknown>): LinkBindInput {
  const sessionUid = readRequiredIdentifier(body, "sessionUid");
  const expectedGeneration = readGeneration(body.expectedGeneration, true);
  const deviceId = readRequiredIdentifier(body, "deviceId");
  const app = readApp(body.app);
  const profileId = readProfileId(body.profileId);
  const workspace = readLocalPath(body.workspace, "workspace");
  const nativeId = readNativeId(body.nativeId);
  const title = readTitle(body.title);
  const tier = readTier(body.tier);
  const mode = readMode(body.mode);
  const model = readOptionalModel(body);
  const keepContext = readBoolean(body.keepContext, "keepContext");
  return {
    sessionUid,
    expectedGeneration,
    deviceId,
    app,
    profileId,
    workspace,
    nativeId,
    title,
    tier,
    mode,
    ...(model !== undefined ? { model } : {}),
    keepContext,
  };
}

function parseGenerationBody(body: Record<string, unknown>): LinkGenerationInput {
  return {
    sessionUid: readRequiredIdentifier(body, "sessionUid"),
    expectedGeneration: readGeneration(body.expectedGeneration, false),
  };
}

function parseWorkbuddyPairingBody(body: Record<string, unknown>): LinkWorkbuddyPairingInput {
  return { sessionUid: readRequiredIdentifier(body, "sessionUid") };
}

function readSessionBridgeApp(value: unknown): LinkSessionBridgeApp {
  if (value !== "antigravity" && value !== "zcode") throw invalidInput("app");
  return value;
}

function parseSessionBridgeGuideBody(body: Record<string, unknown>): LinkSessionBridgeGuideInput {
  return {
    sessionUid: readRequiredIdentifier(body, "sessionUid"),
    app: readSessionBridgeApp(body.app),
    deviceId: readRequiredIdentifier(body, "deviceId"),
  };
}

function parseSessionBridgeSendBody(body: Record<string, unknown>): LinkSessionBridgeSendInput {
  const sessionUid = readRequiredIdentifier(body, "sessionUid");
  const app = readSessionBridgeApp(body.app);
  const deviceId = readRequiredIdentifier(body, "deviceId");
  const requestId = body.requestId;
  if (typeof requestId !== "string" || !IDENTIFIER_RE.test(requestId)) throw invalidInput("requestId");
  const text = body.text;
  if (
    typeof text !== "string"
    || text.length === 0
    || text.length > 32_000
    || text.trim().length === 0
    || text.includes("\u0000")
  ) {
    throw invalidInput("text");
  }
  return { sessionUid, app, deviceId, requestId, text };
}

/* ── Output validation / whitelisting ───────────────────────────────────────────────────────── */

function badResponse(): AgentLinkOutputError {
  return new AgentLinkOutputError();
}

function outString(value: unknown, maxLength: number = MAX_OUTPUT_TEXT_LENGTH): string {
  if (typeof value !== "string" || value.length > maxLength) throw badResponse();
  return value;
}

function outNonEmptyString(value: unknown, maxLength: number = MAX_OUTPUT_ID_LENGTH): string {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength) throw badResponse();
  return value;
}

function outNullableString(value: unknown, maxLength: number = MAX_OUTPUT_TEXT_LENGTH): string | null {
  if (value === null) return null;
  return outString(value, maxLength);
}

function outOptionalString(value: unknown, maxLength: number = MAX_OUTPUT_TEXT_LENGTH): string | undefined {
  if (value === undefined) return undefined;
  return outString(value, maxLength);
}

function outBoolean(value: unknown): boolean {
  if (typeof value !== "boolean") throw badResponse();
  return value;
}

function outLinkApp(value: unknown): LinkApp {
  if (typeof value !== "string" || !(LINK_APPS as readonly string[]).includes(value)) throw badResponse();
  return value as LinkApp;
}

function outLinkTier(value: unknown): LinkTier {
  if (typeof value !== "string" || !(LINK_TIERS as readonly string[]).includes(value)) throw badResponse();
  return value as LinkTier;
}

function outLinkMode(value: unknown): LinkMode {
  if (typeof value !== "string" || !(LINK_MODES as readonly string[]).includes(value)) throw badResponse();
  return value as LinkMode;
}

function outLinkEvidence(value: unknown): LinkEvidence {
  if (typeof value !== "string" || !(LINK_EVIDENCE as readonly string[]).includes(value)) throw badResponse();
  return value as LinkEvidence;
}

function outDevice(raw: unknown): LinkDevice {
  if (!isRecord(raw)) throw badResponse();
  let onlineState: LinkDevice["onlineState"];
  if (raw.onlineState !== undefined) {
    if (raw.onlineState !== "unverified" && raw.onlineState !== "online" && raw.onlineState !== "offline") {
      throw badResponse();
    }
    onlineState = raw.onlineState;
  }
  return {
    deviceId: outNonEmptyString(raw.deviceId),
    label: outString(raw.label),
    online: outBoolean(raw.online),
    ...(onlineState !== undefined ? { onlineState } : {}),
  };
}

function outCapabilities(raw: unknown): LinkCapabilities {
  if (!isRecord(raw) || !isRecord(raw.tiers)) throw badResponse();
  const tiers = raw.tiers;
  const pickedTiers: Record<LinkTier, LinkEvidence> = {
    sidebar: outLinkEvidence(tiers.sidebar),
    background: outLinkEvidence(tiers.background),
    task: outLinkEvidence(tiers.task),
    connector: outLinkEvidence(tiers.connector),
  };
  const create = outBoolean(raw.create);
  const resume = outBoolean(raw.resume);
  const context = outBoolean(raw.context);
  const observe = outBoolean(raw.observe);
  if (raw.models === undefined) {
    return { tiers: pickedTiers, create, resume, context, observe };
  }
  if (!Array.isArray(raw.models)) throw badResponse();
  const models: string[] = [];
  for (const model of raw.models) {
    if (typeof model !== "string" || model.length === 0 || model.length > MAX_MODEL_LENGTH) throw badResponse();
    models.push(model);
  }
  return { tiers: pickedTiers, create, resume, context, observe, models };
}

function outScope(raw: unknown): LinkScope {
  if (!isRecord(raw)) throw badResponse();
  return {
    app: outLinkApp(raw.app),
    deviceId: outNonEmptyString(raw.deviceId),
    profileId: outNonEmptyString(raw.profileId, MAX_OUTPUT_SCOPE_LENGTH),
    workspace: outNonEmptyString(raw.workspace, MAX_OUTPUT_SCOPE_LENGTH),
  };
}

function outEntry(raw: unknown): LinkEntry {
  if (!isRecord(raw)) throw badResponse();
  const app = outLinkApp(raw.app);
  const installedRaw = raw.installed;
  if (installedRaw !== null && typeof installedRaw !== "boolean") throw badResponse();
  const installed: boolean | null = installedRaw;
  const executable = outNullableString(raw.executable);
  const dataDir = outNullableString(raw.dataDir);
  const detail = outString(raw.detail);
  const version = outOptionalString(raw.version);
  const indexPath = outOptionalString(raw.indexPath);
  const databasePath = outOptionalString(raw.databasePath);
  const capabilities = outCapabilities(raw.capabilities);
  let scope: LinkScope | null;
  if (raw.scope === null) {
    scope = null;
  } else {
    scope = outScope(raw.scope);
    if (scope.app !== app) throw badResponse();
  }
  let recommended: LinkTier | null;
  if (raw.recommended === null) {
    recommended = null;
  } else {
    recommended = outLinkTier(raw.recommended);
  }
  return {
    app,
    installed,
    executable,
    dataDir,
    detail,
    ...(version !== undefined ? { version } : {}),
    ...(indexPath !== undefined ? { indexPath } : {}),
    ...(databasePath !== undefined ? { databasePath } : {}),
    capabilities,
    scope,
    recommended,
  };
}

function pickCatalog(raw: unknown): LinkCatalog {
  if (!isRecord(raw)) throw badResponse();
  if (!Array.isArray(raw.devices) || !Array.isArray(raw.entries)) throw badResponse();
  const devices: LinkDevice[] = [];
  for (const device of raw.devices) devices.push(outDevice(device));
  const entries: LinkEntry[] = [];
  for (const entry of raw.entries) entries.push(outEntry(entry));
  return {
    devices,
    entries,
    directReady: outBoolean(raw.directReady),
    commandReady: outBoolean(raw.commandReady),
  };
}

/** Base shared `LinkBinding` whitelist: internal verification/revocation fields are dropped. */
function outBinding(raw: unknown): LinkBinding {
  if (!isRecord(raw)) throw badResponse();
  const app = outLinkApp(raw.app);
  const deviceId = outNonEmptyString(raw.deviceId);
  const profileId = outNonEmptyString(raw.profileId, MAX_OUTPUT_SCOPE_LENGTH);
  const workspace = outNonEmptyString(raw.workspace, MAX_OUTPUT_SCOPE_LENGTH);
  const sessionUid = outNonEmptyString(raw.sessionUid);
  const generation = raw.generation;
  if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0) {
    throw badResponse();
  }
  const title = outString(raw.title);
  const nativeRaw = raw.nativeId;
  const nativeId = nativeRaw === null ? null : outNonEmptyString(nativeRaw, MAX_NATIVE_ID_LENGTH);
  const tier = outLinkTier(raw.tier);
  const mode = outLinkMode(raw.mode);
  let model: string | undefined;
  if (raw.model !== undefined && raw.model !== null) {
    model = outNonEmptyString(raw.model, MAX_MODEL_LENGTH);
  }
  const keepContext = outBoolean(raw.keepContext);
  const status = outNonEmptyString(raw.status, MAX_OUTPUT_ID_LENGTH);
  return {
    app,
    deviceId,
    profileId,
    workspace,
    sessionUid,
    generation,
    title,
    nativeId,
    tier,
    mode,
    ...(model !== undefined ? { model } : {}),
    keepContext,
    status,
  };
}

function pickBindingResult(raw: unknown): LinkBindingResult {
  if (!isRecord(raw) || !hasOwn(raw, "binding")) throw badResponse();
  return { binding: raw.binding === null ? null : outBinding(raw.binding) };
}

function pickBindResult(raw: unknown): LinkBindResult {
  if (!isRecord(raw) || !hasOwn(raw, "binding") || raw.binding === null) throw badResponse();
  return { binding: outBinding(raw.binding) };
}

function outTarget(raw: unknown): LinkTarget {
  if (!isRecord(raw)) throw badResponse();
  const app = outLinkApp(raw.app);
  const deviceId = outNonEmptyString(raw.deviceId);
  const profileId = outNonEmptyString(raw.profileId, MAX_OUTPUT_SCOPE_LENGTH);
  const workspace = outNonEmptyString(raw.workspace, MAX_OUTPUT_SCOPE_LENGTH);
  const nativeId = outNonEmptyString(raw.nativeId, MAX_NATIVE_ID_LENGTH);
  const title = outString(raw.title);
  return { app, deviceId, profileId, workspace, nativeId, title };
}

function pickTargetList(raw: unknown): LinkTargetList {
  if (!isRecord(raw) || !Array.isArray(raw.targets)) throw badResponse();
  const targets: LinkTarget[] = [];
  for (const target of raw.targets) targets.push(outTarget(target));
  return { targets, complete: outBoolean(raw.complete) };
}

function pickObserveResult(raw: unknown): LinkObserveResult {
  if (!isRecord(raw) || !Array.isArray(raw.turns)) throw badResponse();
  const turns: LinkTurn[] = [];
  for (const item of raw.turns) {
    if (!isRecord(item)) throw badResponse();
    const role = item.role;
    if (role !== "user" && role !== "assistant") throw badResponse();
    turns.push({
      role,
      text: outString(item.text),
      eventId: outNonEmptyString(item.eventId, MAX_OUTPUT_ID_LENGTH),
    });
  }
  return { turns };
}

const WORKBUDDY_PAIRING_FIELDS = [
  "code",
  "expiresAt",
  "command",
  "args",
  "root",
  "workspace",
  "mcpJson",
  "mcpConfigPath",
  "setupPrompt",
  "pairRunPrompt",
  "reconnectPrompt",
] as const;
const MAX_WORKBUDDY_CODE_LENGTH = 512;
const MAX_WORKBUDDY_ARG_COUNT = 32;
const MAX_WORKBUDDY_ARG_LENGTH = 4096;
const MAX_WORKBUDDY_PATH_LENGTH = 4096;
const MAX_WORKBUDDY_MCP_JSON_LENGTH = 32768;
const MAX_WORKBUDDY_SETUP_PROMPT_LENGTH = 65536;
const MAX_WORKBUDDY_PAIR_PROMPT_LENGTH = 16384;
const MAX_WORKBUDDY_RECONNECT_PROMPT_LENGTH = 16384;
/** Control characters forbidden inside multiline prompt/JSON text (tab, LF and CR are allowed). */
const MULTILINE_FORBIDDEN_CHARS_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029]/;
/** Shell metacharacters that must never appear in the generated `command` executable path. */
const WORKBUDDY_COMMAND_UNSAFE_RE = /["'&|;<>`$]/;
const WINDOWS_ABSOLUTE_PATH_RE = /^[A-Za-z]:[\\/]/;

function isSafeMultilineText(value: unknown, maxLength: number): value is string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= maxLength
    && !MULTILINE_FORBIDDEN_CHARS_RE.test(value);
}

/** `"node"` or an absolute path whose final segment is node/node.exe (never a shell string). */
function isSafeWorkbuddyCommand(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value === "node") return true;
  if (value.length < 4 || value.length > MAX_WORKBUDDY_PATH_LENGTH) return false;
  if (CONTROL_CHARS_RE.test(value)) return false;
  if (WORKBUDDY_COMMAND_UNSAFE_RE.test(value)) return false;
  if (!(WINDOWS_ABSOLUTE_PATH_RE.test(value) || value.startsWith("/"))) return false;
  return /^node(\.exe)?$/i.test(value.split(/[\\/]/).pop() ?? "");
}

function pickWorkbuddyPairing(raw: unknown): LinkWorkbuddyPairing {
  try {
    if (!isRecord(raw)) throw badResponse();
    const ownKeys = Object.keys(raw);
    if (ownKeys.length !== WORKBUDDY_PAIRING_FIELDS.length) throw badResponse();
    for (const key of WORKBUDDY_PAIRING_FIELDS) {
      if (!hasOwn(raw, key)) throw badResponse();
    }
    const code = raw.code;
    if (
      typeof code !== "string"
      || code.length === 0
      || code.length > MAX_WORKBUDDY_CODE_LENGTH
      || CONTROL_CHARS_RE.test(code)
    ) throw badResponse();
    const expiresAt = raw.expiresAt;
    if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt) || expiresAt <= 0) throw badResponse();
    const command = raw.command;
    if (!isSafeWorkbuddyCommand(command)) throw badResponse();
    const argsRaw = raw.args;
    if (
      !Array.isArray(argsRaw)
      || argsRaw.length < 1
      || argsRaw.length > MAX_WORKBUDDY_ARG_COUNT
    ) throw badResponse();
    const args: string[] = [];
    for (const item of argsRaw) {
      if (
        typeof item !== "string"
        || item.length === 0
        || item.length > MAX_WORKBUDDY_ARG_LENGTH
        || item.includes("\u0000")
      ) throw badResponse();
      args.push(item);
    }
    // A launch argument must never carry the one-time pairing code (it belongs only to the prompts).
    if (args.some((item) => item.includes(code))) throw badResponse();
    const root = raw.root;
    if (
      typeof root !== "string"
      || root.length === 0
      || root.length > MAX_WORKBUDDY_PATH_LENGTH
      || CONTROL_CHARS_RE.test(root)
    ) throw badResponse();
    const workspace = raw.workspace;
    if (
      typeof workspace !== "string"
      || workspace.length === 0
      || workspace.length > MAX_WORKBUDDY_PATH_LENGTH
      || CONTROL_CHARS_RE.test(workspace)
    ) throw badResponse();
    const mcpConfigPath = raw.mcpConfigPath;
    if (
      typeof mcpConfigPath !== "string"
      || mcpConfigPath.length === 0
      || mcpConfigPath.length > MAX_WORKBUDDY_PATH_LENGTH
      || CONTROL_CHARS_RE.test(mcpConfigPath)
    ) throw badResponse();
    const mcpJson = raw.mcpJson;
    if (!isSafeMultilineText(mcpJson, MAX_WORKBUDDY_MCP_JSON_LENGTH)) throw badResponse();
    let parsedMcp: unknown;
    try {
      parsedMcp = JSON.parse(mcpJson);
    } catch {
      throw badResponse();
    }
    if (!isRecord(parsedMcp) || !isRecord(parsedMcp.mcpServers)) throw badResponse();
    const mcpEntry = parsedMcp.mcpServers["superfish-link"];
    if (!isRecord(mcpEntry)) throw badResponse();
    if (mcpEntry.type !== "stdio") throw badResponse();
    // The snippet must describe exactly the validated launch setup (no wire tampering).
    if (mcpEntry.command !== command) throw badResponse();
    if (!Array.isArray(mcpEntry.args) || mcpEntry.args.length !== args.length) throw badResponse();
    for (let index = 0; index < args.length; index += 1) {
      if (mcpEntry.args[index] !== args[index]) throw badResponse();
    }
    // The wire snippet must never smuggle the one-time code anywhere (plain values, env, ...).
    if (mcpJson.includes(code)) throw badResponse();
    // The entry is exactly { type, command, args }: no env/description or other extra keys.
    if (
      Object.keys(mcpEntry).length !== 3
      || !hasOwn(mcpEntry, "type")
      || !hasOwn(mcpEntry, "command")
      || !hasOwn(mcpEntry, "args")
    ) throw badResponse();
    const setupPrompt = raw.setupPrompt;
    if (!isSafeMultilineText(setupPrompt, MAX_WORKBUDDY_SETUP_PROMPT_LENGTH)) throw badResponse();
    if (!setupPrompt.includes(code) || !setupPrompt.includes(mcpConfigPath) || !setupPrompt.includes("信任")) {
      throw badResponse();
    }
    const pairRunPrompt = raw.pairRunPrompt;
    if (!isSafeMultilineText(pairRunPrompt, MAX_WORKBUDDY_PAIR_PROMPT_LENGTH)) throw badResponse();
    if (
      !pairRunPrompt.includes(code)
      || !pairRunPrompt.includes("workbuddy_pair")
      || !pairRunPrompt.includes("workbuddy_claim")
    ) throw badResponse();
    // The prompt shown by the current WorkBuddy session must equal the step-2 copy button verbatim.
    if (!setupPrompt.includes(pairRunPrompt)) throw badResponse();
    const reconnectPrompt = raw.reconnectPrompt;
    if (!isSafeMultilineText(reconnectPrompt, MAX_WORKBUDDY_RECONNECT_PROMPT_LENGTH)) throw badResponse();
    if (!reconnectPrompt.includes("workbuddy_claim")) throw badResponse();
    // Recovery prompts must never carry the one-time pairing code.
    if (reconnectPrompt.includes(code)) throw badResponse();
    return {
      code,
      expiresAt,
      command,
      args,
      root,
      workspace,
      mcpJson,
      mcpConfigPath,
      setupPrompt,
      pairRunPrompt,
      reconnectPrompt,
    };
  } catch {
    throw badResponse();
  }
}

/* ── Session bridge output whitelists ───────────────────────────────────────────────────────── */

const SESSION_BRIDGE_GUIDE_FIELDS = [
  "app",
  "workspace",
  "mcpName",
  "command",
  "args",
  "mcpConfigPath",
  "uiEntry",
  "activationNote",
  "mcpJson",
  "code",
  "expiresAt",
  "setupPrompt",
  "pairRunPrompt",
  "resumePrompt",
] as const;
const MAX_SESSION_BRIDGE_REPLY_LENGTH = 64_000;
const MAX_SESSION_BRIDGE_DETAIL_LENGTH = 500;
const MAX_SESSION_BRIDGE_REASON_LENGTH = 300;
const SESSION_BRIDGE_STATUS_STATES = ["unpaired", "paired-idle", "online"] as const;
const SESSION_BRIDGE_SEND_STATUSES = ["completed", "rejected", "uncertain", "timeout"] as const;
/** A replyToken-shaped random hex string must never appear in a status detail. */
const LONG_HEX_RE = /[0-9a-f]{24,}/i;

function outBridgeSingleLine(value: unknown, maxLength: number): string {
  if (
    typeof value !== "string"
    || value.length === 0
    || value.length > maxLength
    || CONTROL_CHARS_RE.test(value)
  ) {
    throw badResponse();
  }
  return value;
}

function outBridgeMultiline(value: unknown, maxLength: number): string {
  if (!isSafeMultilineText(value, maxLength)) throw badResponse();
  return value;
}

function pickSessionBridgeGuide(raw: unknown, expectedApp: LinkSessionBridgeApp): LinkSessionBridgeGuide {
  try {
    if (!isRecord(raw)) throw badResponse();
    if (Object.keys(raw).length !== SESSION_BRIDGE_GUIDE_FIELDS.length) throw badResponse();
    for (const key of SESSION_BRIDGE_GUIDE_FIELDS) {
      if (!hasOwn(raw, key)) throw badResponse();
    }
    if (raw.app !== expectedApp) throw badResponse();
    const code = raw.code;
    if (
      typeof code !== "string"
      || code.length === 0
      || code.length > MAX_WORKBUDDY_CODE_LENGTH
      || CONTROL_CHARS_RE.test(code)
    ) {
      throw badResponse();
    }
    const expiresAt = raw.expiresAt;
    if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt) || expiresAt <= 0) throw badResponse();
    const command = raw.command;
    if (!isSafeWorkbuddyCommand(command)) throw badResponse();
    const argsRaw = raw.args;
    if (
      !Array.isArray(argsRaw)
      || argsRaw.length < 1
      || argsRaw.length > MAX_WORKBUDDY_ARG_COUNT
    ) {
      throw badResponse();
    }
    const args: string[] = [];
    for (const item of argsRaw) {
      if (
        typeof item !== "string"
        || item.length === 0
        || item.length > MAX_WORKBUDDY_ARG_LENGTH
        || item.includes("\u0000")
      ) {
        throw badResponse();
      }
      args.push(item);
    }
    if (args.some((item) => item.includes(code))) throw badResponse();
    const workspace = outBridgeSingleLine(raw.workspace, MAX_WORKBUDDY_PATH_LENGTH);
    if (workspace.includes(code)) throw badResponse();
    const mcpConfigPath = outBridgeSingleLine(raw.mcpConfigPath, MAX_WORKBUDDY_PATH_LENGTH);
    if (mcpConfigPath.includes(code)) throw badResponse();
    const mcpName = outBridgeSingleLine(raw.mcpName, 256);
    if (mcpName !== SESSION_BRIDGE_MCP_NAME) throw badResponse();
    const uiEntry = outBridgeSingleLine(raw.uiEntry, MAX_WORKBUDDY_PATH_LENGTH);
    const activationNote = outBridgeSingleLine(raw.activationNote, MAX_WORKBUDDY_PATH_LENGTH);
    const mcpJson = outBridgeMultiline(raw.mcpJson, MAX_WORKBUDDY_MCP_JSON_LENGTH);
    if (mcpJson.includes(code)) throw badResponse();
    let parsedMcp: unknown;
    try {
      parsedMcp = JSON.parse(mcpJson);
    } catch {
      throw badResponse();
    }
    if (!isRecord(parsedMcp)) throw badResponse();
    let mcpEntry: unknown;
    if (expectedApp === "antigravity") {
      if (!isRecord(parsedMcp.mcpServers)) throw badResponse();
      mcpEntry = parsedMcp.mcpServers[SESSION_BRIDGE_MCP_NAME];
    } else {
      if (!isRecord(parsedMcp.mcp) || !isRecord(parsedMcp.mcp.servers)) throw badResponse();
      mcpEntry = parsedMcp.mcp.servers[SESSION_BRIDGE_MCP_NAME];
    }
    if (!isRecord(mcpEntry)) throw badResponse();
    if (mcpEntry.type !== "stdio") throw badResponse();
    if (mcpEntry.command !== command) throw badResponse();
    if (!Array.isArray(mcpEntry.args) || mcpEntry.args.length !== args.length) throw badResponse();
    for (let index = 0; index < args.length; index += 1) {
      if (mcpEntry.args[index] !== args[index]) throw badResponse();
    }
    // The snippet must describe exactly the validated launch setup (no wire tampering).
    if (expectedApp === "antigravity") {
      if (
        Object.keys(mcpEntry).length !== 3
        || !hasOwn(mcpEntry, "type")
        || !hasOwn(mcpEntry, "command")
        || !hasOwn(mcpEntry, "args")
      ) {
        throw badResponse();
      }
    } else {
      if (
        Object.keys(mcpEntry).length !== 4
        || !hasOwn(mcpEntry, "type")
        || !hasOwn(mcpEntry, "command")
        || !hasOwn(mcpEntry, "args")
        || !hasOwn(mcpEntry, "enabled")
      ) {
        throw badResponse();
      }
      if (mcpEntry.enabled !== true) throw badResponse();
    }
    const setupPrompt = outBridgeMultiline(raw.setupPrompt, MAX_WORKBUDDY_SETUP_PROMPT_LENGTH);
    if (!setupPrompt.includes(code)) throw badResponse();
    const pairRunPrompt = outBridgeMultiline(raw.pairRunPrompt, MAX_WORKBUDDY_PAIR_PROMPT_LENGTH);
    if (
      !pairRunPrompt.includes(code)
      || !pairRunPrompt.includes("bridge_pair")
      || !pairRunPrompt.includes("bridge_claim")
    ) {
      throw badResponse();
    }
    if (!setupPrompt.includes(pairRunPrompt)) throw badResponse();
    const resumePrompt = outBridgeMultiline(raw.resumePrompt, MAX_WORKBUDDY_RECONNECT_PROMPT_LENGTH);
    if (!resumePrompt.includes("bridge_claim")) throw badResponse();
    // Recovery prompts must never carry the one-time pairing code.
    if (resumePrompt.includes(code)) throw badResponse();
    return {
      app: expectedApp,
      workspace,
      mcpName,
      command,
      args,
      mcpConfigPath,
      uiEntry,
      activationNote,
      mcpJson,
      code,
      expiresAt,
      setupPrompt,
      pairRunPrompt,
      resumePrompt,
    };
  } catch {
    throw badResponse();
  }
}

function pickSessionBridgeStatus(raw: unknown, expectedApp: LinkSessionBridgeApp): LinkSessionBridgeStatus {
  try {
    if (!isRecord(raw)) throw badResponse();
    const keys = Object.keys(raw);
    if (
      keys.length !== 4
      || !hasOwn(raw, "app")
      || !hasOwn(raw, "workspace")
      || !hasOwn(raw, "state")
      || !hasOwn(raw, "detail")
    ) {
      throw badResponse();
    }
    if (raw.app !== expectedApp) throw badResponse();
    const workspace = outBridgeSingleLine(raw.workspace, MAX_WORKBUDDY_PATH_LENGTH);
    const state = raw.state;
    if (typeof state !== "string" || !(SESSION_BRIDGE_STATUS_STATES as readonly string[]).includes(state)) {
      throw badResponse();
    }
    const detail = outBridgeSingleLine(raw.detail, MAX_SESSION_BRIDGE_DETAIL_LENGTH);
    if (LONG_HEX_RE.test(detail) || detail.includes("replyToken")) throw badResponse();
    return {
      app: expectedApp,
      workspace,
      state: state as LinkSessionBridgeState,
      detail,
    };
  } catch {
    throw badResponse();
  }
}

function pickSessionBridgeSendResult(raw: unknown): LinkSessionBridgeSendResult {
  try {
    if (!isRecord(raw) || !hasOwn(raw, "status")) throw badResponse();
    for (const key of Object.keys(raw)) {
      if (key !== "status" && key !== "reply" && key !== "reason") throw badResponse();
    }
    const status = raw.status;
    if (typeof status !== "string" || !(SESSION_BRIDGE_SEND_STATUSES as readonly string[]).includes(status)) {
      throw badResponse();
    }
    if (status === "completed") {
      if (hasOwn(raw, "reason") && raw.reason !== undefined) throw badResponse();
      const reply = raw.reply;
      if (
        typeof reply !== "string"
        || reply.length === 0
        || reply.length > MAX_SESSION_BRIDGE_REPLY_LENGTH
        || reply.includes("\u0000")
      ) {
        throw badResponse();
      }
      return { status: "completed", reply };
    }
    if (hasOwn(raw, "reply") && raw.reply !== undefined) throw badResponse();
    const reason = raw.reason;
    if (
      typeof reason !== "string"
      || reason.length === 0
      || reason.length > MAX_SESSION_BRIDGE_REASON_LENGTH
      || CONTROL_CHARS_RE.test(reason)
    ) {
      throw badResponse();
    }
    return { status: status as LinkSessionBridgeSendStatus, reason };
  } catch {
    throw badResponse();
  }
}

function pickSessionBridgeReset(raw: unknown, expectedApp: LinkSessionBridgeApp): LinkSessionBridgeResetResult {
  try {
    if (!isRecord(raw)) throw badResponse();
    const keys = Object.keys(raw);
    if (keys.length !== 2 || !hasOwn(raw, "app") || !hasOwn(raw, "reset")) throw badResponse();
    if (raw.app !== expectedApp || raw.reset !== true) throw badResponse();
    return { app: expectedApp, reset: true };
  } catch {
    throw badResponse();
  }
}
