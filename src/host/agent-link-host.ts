/**
 * Agent Link host assembly (`src/host/agent-link-host.ts`).
 *
 * Single place that wires the runtime ports, the core AgentLinkService, the DSH/Codex driver
 * factories, the relay/command listeners, the owner routes ports and the forwarding port.
 * `src/host/index.ts` only calls `createAgentLinkHostAssembly()` and passes the returned pieces
 * to the existing adapters/routes; everything else is testable in isolation with synthetic host
 * dependencies (no real app launch, no real account, no real session).
 */
import { closeSync, openSync, readSync, statSync, realpathSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import { homedir, userInfo } from "node:os";
import { basename, delimiter, dirname, extname, isAbsolute, join, resolve } from "node:path";
import type {
  LinkApp,
  LinkCapabilities,
  LinkDiscovery,
  LinkDriver,
  LinkEvidence,
  LinkScope,
  LinkTarget,
  LinkTier,
  LinkTurn,
} from "../shared/agent-link.ts";
import type { DomainResult } from "../domain/types.ts";
import type { SessionView } from "../domain/projects.ts";
import type { RuntimeNodeView } from "../domain/runtime-stations.ts";
import type { CallAttributionOptions } from "../domain/engine.ts";
import { sha256Hex } from "../domain/hashing.ts";
import type { SqlDatabase } from "../storage/sqlite-engine.ts";
import type { DshSessionControllerFullLike, DshWorkspaceRegistryFullLike } from "../app/steering-dispatcher.ts";
import type { AgentLinkMirror } from "../app/adapters/agent-link-mirror.ts";
import { createAgentLinkMirror } from "../app/adapters/agent-link-mirror.ts";
import type { AgentLinkForwardPort, AgentLinkForwardSummary } from "../app/forward-service.ts";
import {
  AgentLinkService,
  type AgentLinkAuthorization,
  type AgentLinkBinding,
} from "../app/orchestration/agent-link-service.ts";
import { SessionNotesService } from "../app/sidebar-rail/session-notes-service.ts";
import type { HostContextLike } from "./host-ctx.ts";
import { resolveDshHomeDir } from "./host-ctx.ts";
import {
  readSharedNotesForContext,
  SHARED_NOTES_MAX_CHARS,
  SHARED_NOTES_MAX_COUNT,
  type SharedNoteLike,
} from "./shared-memory-context.ts";
import {
  COLD_IDENTITY_MISMATCH_CODE,
  createAgentLinkRuntime,
  isTrustedLinkFingerprint,
  type AgentLinkRemoteBridgePort,
  type AgentLinkRuntime,
  type AgentLinkRuntimePorts,
  type AgentLinkSelections,
  type LinkAppSelection,
  type LinkCreatedDriver,
  type LinkDriverHints,
  type LinkHostSession,
  type LinkRuntimeDevice,
  type LinkSelectionValidationInput,
  type LinkVerifiedApp,
} from "./agent-link-runtime.ts";
import {
  installAgentLinkRelay,
  type AgentLinkRelayCleanup,
  type AgentLinkRelayContext,
} from "./agent-link-relay.ts";
import {
  installAgentLinkCommand,
  type AgentLinkCommandHandle,
} from "./agent-link-command.ts";
import {
  createDshLinkDriver,
  type DshLinkDriverOptions,
  type DshLinkPreStepHandler,
  type DshLinkSessionControllerLike,
  type DshLinkWorkspaceRegistryLike,
} from "./adapters/agent-link-dsh.ts";
import {
  createCodexLinkDriver,
  discoverCodexInstallation,
  resolveCodexHome,
  type CodexLinkDriver,
  type CodexLinkDriverOptions,
} from "./adapters/agent-link-codex.ts";
import {
  ACP_LINK_APPS,
  createAcpLinkDriver,
  explainOtherAppWithoutService,
  type AcpLinkApp,
  type AcpLinkDriverOptions,
  type AcpServerIdentity,
  type AcpServerVerifier,
} from "./adapters/agent-link-acp.ts";
import {
  createAgyModelsExecutor,
  queryAgyModels,
  type AgyModelsQueryExecutor,
} from "./adapters/agent-link-agy-models.ts";
import {
  PersistentAcpClientPool,
  type AcpLaunch,
  type PersistentAcpClient,
} from "./acp-prototype/PersistentAcpClientPool.ts";
import { discoverAgentLinks } from "./adapters/agent-link-discovery.ts";
import {
  createLocalConnectorRegistry,
  isLocalConnectorApp,
  localConnectorConfigEnvKey,
  localConnectorUnconfiguredReason,
  LOCAL_CONNECTOR_EXECUTABLES,
  type AgentLinkLocalConnectorsConfig,
  type LocalConnectorApp,
  type NormalizedLocalConnector,
} from "./adapters/agent-link-local-connectors.ts";
import {
  LOCAL_PORT_APPS,
  inspectLocalEntry,
  safeLocalPortFailureReason,
  sameLocalCapabilities,
  sanitizeLocalEntry,
  sanitizeLocalIdentity,
  type LocalEntry,
  type LocalPort,
  type LocalPortApp,
} from "./adapters/agent-link-local-ports.ts";
import {
  buildWorkBuddyConnectorArgs,
  buildWorkBuddyPairingGuide,
  resolveWorkBuddyNodeCommand,
} from "./adapters/agent-link-workbuddy-local.ts";
import {
  createSessionBridgeManager,
  resolveBridgeNodeCommand,
  type SessionBridgeManager,
  type SessionBridgeTaskResult,
} from "./session-bridge-manager.ts";
import {
  isAgentLinkLocalPath,
  type LinkBindResult,
  type AgentLinkRoutePorts,
  type LinkSessionBridgeApp,
  type LinkSessionBridgeGuide,
  type LinkSessionBridgeResetResult,
  type LinkSessionBridgeSendResult,
  type LinkSessionBridgeStatus,
  type LinkWorkbuddyPairing,
  type LinkWorkbuddyPairingInput,
} from "./routes/agent-link-routes.ts";
import {
  buildRemoteDriverFactoryMjs,
  defaultRemoteBridgeSessionFactory,
  defaultRemoteTunnelFactory,
  remoteBridgeKeyOf,
  remoteDriverUploadFiles,
  type RemoteBridgeSessionFactory,
  type RemoteBridgeStartRequest,
  type RemoteBridgeDeviceConfig,
  type RemoteTunnelFactory,
  type RemoteTunnelRequest,
} from "./adapters/agent-link-remote-factory.ts";
import { createRemoteTunnelDshDriver } from "./adapters/agent-link-remote-dsh-driver.ts";
import {
  createRemoteSshLinkDriver,
  type RemoteBridgeSession,
  type RemoteSshTarget,
  type SshLocalTunnel,
} from "./adapters/agent-link-remote-ssh.ts";

export type {
  RemoteBridgeDeviceConfig,
  RemoteBridgeSessionFactory,
  RemoteBridgeStartRequest,
  RemoteTunnelFactory,
  RemoteTunnelRequest,
} from "./adapters/agent-link-remote-factory.ts";
export type { LocalEntry, LocalPort, LocalPortApp } from "./adapters/agent-link-local-ports.ts";

/* ----------------------------------------------------------------------------------------- */
/* Public contract                                                                           */
/* ----------------------------------------------------------------------------------------- */

/** Minimal trusted engine surface needed by the host assembly (the real SuperfishEngine matches). */
export interface AgentLinkHostEngine {
  getSessionByUid(sessionUid: string): DomainResult<SessionView | null>;
  getSessionByHostId(host: string, hostSessionId: string): DomainResult<SessionView | null>;
  listRuntimeNodes(): DomainResult<readonly RuntimeNodeView[]>;
}

/** Test seams: production uses real factories; tests inject synthetic, side-effect-free ones. */
/** Minimal shared ACP pool surface (tests may inject an in-memory pool instead of the class). */
export interface AcpClientPoolLike {
  acquire(launch: AcpLaunch): Promise<PersistentAcpClient>;
  close(key: string): Promise<unknown> | unknown;
  shutdown?(drainMs?: number): Promise<void>;
}

/** Trusted host-owned context for resolving an ACP launch (never built from HTTP input). */
export interface AcpLaunchResolverContext {
  workspace: string;
  selection?: LinkAppSelection;
  discovery: LinkDiscovery | null;
}

export type AcpLaunchResolver = (app: AcpLinkApp, context: AcpLaunchResolverContext) => AcpLaunch | null;

export interface AgentLinkHostDriverOverrides {
  readonly createDshDriver?: (options: DshLinkDriverOptions) => LinkDriver;
  readonly createCodexDriver?: (options: CodexLinkDriverOptions) => CodexLinkDriver;
  readonly discoverMetadata?: (selections: AgentLinkSelections) => Promise<readonly LinkDiscovery[]>;
  /** Test seam replacing the real ACP driver factory. */
  readonly createAcpDriver?: (options: AcpLinkDriverOptions) => Promise<LinkDriver>;
  /** Test seam for the shared ACP pool; production lazily creates PersistentAcpClientPool. */
  readonly acpPool?: AcpClientPoolLike;
  /** Test seam replacing the host-owned `agy models` advisory listing executor (local antigravity only). */
  readonly agyModelsExecutor?: AgyModelsQueryExecutor;
  /** Trusted ACP launch resolver; production defaults to PATH agy.exe for antigravity only. */
  readonly acpLaunchResolver?: AcpLaunchResolver;
}

export interface AgentLinkHostAssemblyOptions {
  readonly ctx: HostContextLike;
  readonly controlDb: SqlDatabase;
  readonly engine: AgentLinkHostEngine;
  readonly getSessionController: () => DshSessionControllerFullLike | null | undefined;
  readonly getWorkspaceRegistry?: () => DshWorkspaceRegistryFullLike | null | undefined;
  /** Trusted remote-access check for one session id; defaults to `ctx.remoteAccess.allows`. */
  readonly remoteAccessAllows?: (sessionId: string) => boolean;
  /** The same mirror instance used by corpus extraction/backfill; created here when omitted. */
  readonly mirror?: AgentLinkMirror;
  readonly drivers?: AgentLinkHostDriverOverrides;
  readonly now?: () => string;
  /**
   * Configured cross-device bridge channels (test seam; the environment variable
   * `AGENT_LINK_REMOTE_BRIDGES_JSON` adds or overrides entries by deviceId).
   */
  readonly remoteBridges?: readonly RemoteBridgeDeviceConfig[];
  /**
   * Isolated-host bridge RPC bearer token. Wins over
   * `SUPERFISH_AGENT_LINK_BRIDGE_TOKEN`; only values with at least 32 characters enable the
   * `/agent-links/bridge-rpc` port. Without one the port property is never installed.
   */
  readonly bridgeToken?: string;
  /** Isolated-host bridge profile identity override (default `dshProfileFingerprint()`). */
  readonly bridgeProfileId?: string;
  /** Test seam replacing the default loopback tunnel factory. */
  readonly remoteTunnelFactory?: RemoteTunnelFactory;
  /** Test seam replacing the default SSH bridge session factory. */
  readonly remoteBridgeSessionFactory?: RemoteBridgeSessionFactory;
  /**
   * Host-trusted registry of explicitly installed local background connectors (WorkBuddy /
   * ZCode only). Default unconfigured: nothing is registered or launched. Never supplied by
   * HTTP requests or messages.
   */
  readonly localConnectors?: AgentLinkLocalConnectorsConfig;
  /**
   * Host-injected local-link ports for WorkBuddy / ZCode. Used only when the explicit legacy
   * connector registry is unconfigured for that app and no saved/hand-entered location
   * selection exists. Never supplied by HTTP requests or messages.
   */
  readonly localPorts?: Partial<Record<"workbuddy" | "zcode", LocalPort>>;
  /**
   * Test seam for the opt-in session bridge's isolated base directory. When omitted the host
   * derives a sibling of the injected WorkBuddy port root (`<dataDir>/agent-link/session-bridge`);
   * when neither exists the bridge guide answers UNSUPPORTED. Never supplied by HTTP or messages.
   */
  readonly sessionBridgeRoot?: string;
}

/** Host-trusted pairing-code response exposed on routePorts until the routes layer wires it. */
export interface AgentLinkLocalPairingCode {
  readonly code: string;
  readonly expiresAt: number;
}

/** Host-trusted WorkBuddy stdio MCP launch setup (never contains a pairing code or secret). */
export interface AgentLinkWorkBuddyConnectorSetup {
  readonly command: string;
  readonly args: readonly string[];
  readonly root: string;
  readonly workspace: string;
}

/** Existing route surface plus the host-trusted local pairing request (no HTTP route added here). */
export interface AgentLinkHostRoutePorts extends AgentLinkRoutePorts {
  requestLocalPairingCode(app: "workbuddy", sessionUid: string): Promise<AgentLinkLocalPairingCode>;
  workbuddyConnectorSetup(sessionUid: string): AgentLinkWorkBuddyConnectorSetup;
  workbuddyPairing(
    input: LinkWorkbuddyPairingInput,
    attribution?: CallAttributionOptions,
  ): Promise<LinkWorkbuddyPairing>;
}

export interface AgentLinkHostAssembly {
  readonly service: AgentLinkService;
  readonly runtime: AgentLinkRuntime;
  readonly routePorts: AgentLinkHostRoutePorts;
  readonly agentLinkForward: AgentLinkForwardPort;
  readonly mirror: AgentLinkMirror;
  readonly relayCleanup: AgentLinkRelayCleanup;
  readonly commandHandle: AgentLinkCommandHandle;
  readonly directReady: () => boolean;
  readonly commandReady: () => boolean;
  readonly dispose: () => Promise<void>;
}

/* ----------------------------------------------------------------------------------------- */
/* Constants & small helpers                                                                 */
/* ----------------------------------------------------------------------------------------- */

const SETTINGS_WRITER = "agent-link";
const SELECTIONS_KEY = "agent_link_selections:v1";
const LOCATION_PROOF_KEY = "agent_link_location_proof:v1";
const TOMBSTONE_PREFIX = "agent_link_tombstone:dsh:";
const FINGERPRINT_PREFIX = "agent_link_fp:";
/** Verification evidence expires; stale proof must be re-probed instead of reused. */
const VERIFICATION_TTL_MS = 5 * 60_000;
const REMOTE_TUNNEL_CLOSE_TIMEOUT_MS = 250;

const OFFICIAL_EXECUTABLES: Readonly<Record<LinkApp, string>> = {
  dsh: "DeepSeek Harness.exe",
  chatgpt: "ChatGPT.exe",
  codex: "codex.exe",
  antigravity: "Antigravity.exe",
  workbuddy: "WorkBuddy.exe",
  zcode: "ZCode.exe",
};

const ACP_VERIFY_TIMEOUT_MS = 15_000;

/** CLI executable names proven by the ACP research; desktop names remain metadata only. */
const ACP_CLI_EXECUTABLES: Readonly<Record<AcpLinkApp, readonly string[]>> = {
  antigravity: ["agy.exe"],
  workbuddy: LOCAL_CONNECTOR_EXECUTABLES.workbuddy,
  zcode: LOCAL_CONNECTOR_EXECUTABLES.zcode,
};

const ACP_DISPLAY_NAMES: Readonly<Record<AcpLinkApp, string>> = {
  antigravity: "Antigravity",
  workbuddy: "WorkBuddy",
  zcode: "ZCode",
};

const ACP_EVIDENCE_LABEL: Readonly<Record<LinkEvidence, string>> = {
  available: "可用",
  unsupported: "不支持",
  unknown: "未确认",
  offline: "离线",
  auth: "需认证",
  setup: "需安装配置",
};

const DEVICE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const ALL_LINK_APPS: readonly LinkApp[] = ["dsh", "chatgpt", "codex", "antigravity", "workbuddy", "zcode"];
const INACTIVE_BINDING_STATUSES = new Set(["unbound", "cleared", "revoked"]);

/**
 * Runtime error vocabulary → routes `PORT_FAILURES` vocabulary. Codes not in this table are
 * passed through unchanged (core codes such as STALE_BINDING/TARGET_CLAIMED already match).
 */
const RUNTIME_TO_ROUTE_CODE: Readonly<Record<string, string>> = {
  UNAVAILABLE: "DRIVER_UNAVAILABLE",
  UNSUPPORTED: "TIER_NOT_AVAILABLE",
  UNKNOWN: "TARGET_UNKNOWN",
  DELETED: "TARGET_DELETED",
  ARCHIVED: "TARGET_ARCHIVED",
  BUSY: "TARGET_BUSY",
  MISMATCH: "TARGET_MISMATCH",
  OFFLINE: "TARGET_OFFLINE",
  AUTH: "TARGET_AUTH",
  NO_TARGET: "INVALID_INPUT",
  GENERATION_CONFLICT: "STALE_BINDING",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Strict comparison for the host-owned connector environment map: identical own key set,
 * string keys/values and no extra, missing or altered entries. Anything else fails closed.
 */
function exactFixedEnvMatches(actual: unknown, expected: unknown): boolean {
  if (!isRecord(actual) || !isRecord(expected)) return false;
  const actualKeys = Object.keys(actual);
  const expectedKeys = Object.keys(expected);
  if (actualKeys.length !== expectedKeys.length) return false;
  for (const key of expectedKeys) {
    if (!Object.prototype.hasOwnProperty.call(actual, key)) return false;
    if (typeof expected[key] !== "string" || typeof actual[key] !== "string") return false;
    if (actual[key] !== expected[key]) return false;
  }
  for (const key of actualKeys) {
    if (!Object.prototype.hasOwnProperty.call(expected, key)) return false;
  }
  return true;
}

/** Join UI copy fragments so each literal stays readable without huge single strings. */
function m(...parts: readonly string[]): string {
  return parts.join("");
}

function codedError(code: string, message: string, cause?: unknown): Error {
  return Object.assign(new Error(message, cause !== undefined ? { cause } : undefined), { code });
}

/**
 * Synchronous host/session readers cannot await an unexpected thenable result. Observe
 * its rejection in place (no wait/retry/reuse) and treat it as unavailable. Hostile
 * thenables that throw while `then` is inspected are also treated as unusable and contained.
 */
function consumeUnusableThenable(value: unknown): boolean {
  let then: unknown;
  try {
    if ((typeof value !== "object" && typeof value !== "function") || value === null) return false;
    then = (value as { then?: unknown }).then;
  } catch {
    return true;
  }
  if (typeof then !== "function") return false;
  try {
    void Promise.resolve(value).catch(() => {});
  } catch {
    /* a hostile thenable that throws during adoption is already contained */
  }
  return true;
}

/**
 * Host-only evidence that a cold-start factory positively confirmed an identity or
 * configuration-domain mismatch. The marker never crosses the public wire; runtime only
 * receives the dedicated internal cold-mismatch code and must never infer this from text.
 */
const coldMismatchErrors = new WeakSet<object>();

function coldMismatchError(message: string): Error {
  const error = codedError(COLD_IDENTITY_MISMATCH_CODE, message);
  coldMismatchErrors.add(error);
  return error;
}

function isColdMismatchError(error: unknown): boolean {
  return typeof error === "object" && error !== null && coldMismatchErrors.has(error);
}

/**
 * Map a runtime error into the routes error vocabulary. The observe parser deliberately
 * collapses core `rejected` statuses to code UNKNOWN while carrying the exact reason as the
 * message; those two well-known reasons map back to their true route codes.
 */
function toRoutePortError(error: unknown): unknown {
  if (!isRecord(error) || typeof error.code !== "string") return error;
  const code = error.code.trim().toUpperCase();
  const message = typeof error.message === "string" ? error.message : "";
  let mapped: string | undefined;
  if (code === "UNKNOWN" && message === "STALE_BINDING") mapped = "STALE_BINDING";
  else if (code === "UNKNOWN" && message === "NOT_BOUND") mapped = "NOT_BOUND";
  else mapped = RUNTIME_TO_ROUTE_CODE[code];
  if (mapped === undefined) return error;
  return codedError(mapped, message || "智能体接入操作失败。", error);
}

function sameScope(a: { app: string; deviceId: string; profileId: string; workspace: string }, b: {
  app: string;
  deviceId: string;
  profileId: string;
  workspace: string;
}): boolean {
  return a.app === b.app && a.deviceId === b.deviceId && a.profileId === b.profileId && a.workspace === b.workspace;
}

function scopeKey(scope: Pick<LinkScope, "deviceId" | "app" | "profileId" | "workspace">): string {
  return JSON.stringify([scope.deviceId, scope.app, scope.profileId, scope.workspace]);
}

/** Realpath-normalized path key; Windows comparisons are case-insensitive (same as the adapters). */
function pathKey(raw: string): string {
  let real = raw;
  try {
    real = realpathSync.native(raw);
  } catch {
    /* keep the lexical path when the directory is not present */
  }
  real = real.replace(/[\\/]+$/, "");
  if (real.length === 0) real = raw;
  return process.platform === "win32" ? real.toLowerCase() : real;
}

function existingDirectory(raw: unknown): string | null {
  try {
    if (typeof raw !== "string" || raw.length === 0) return null;
    if (!isAbsolute(raw)) return null;
    if (!isAgentLinkLocalPath(raw)) return null;
    const real = realpathSync.native(raw);
    if (!isAgentLinkLocalPath(real)) return null;
    if (!statSync(real).isDirectory()) return null;
    return real;
  } catch {
    return null;
  }
}

/** Executable candidates are real PE files, never the same-named text placeholders. */
function hasExecutableHeader(realPath: string): boolean {
  let fd: number | null = null;
  try {
    fd = openSync(realPath, "r");
    const header = Buffer.alloc(2);
    const count = readSync(fd, header, 0, 2, 0);
    return count === 2 && header[0] === 0x4d && header[1] === 0x5a;
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

/** Canonical real path of an existing non-empty executable file (PE header checked for .exe). */
function existingExecutableFile(raw: unknown): string | null {
  try {
    if (typeof raw !== "string" || raw.length === 0) return null;
    if (!isAbsolute(raw) || !isAgentLinkLocalPath(raw)) return null;
    const real = realpathSync.native(raw);
    if (!isAgentLinkLocalPath(real)) return null;
    const stat = statSync(real);
    if (!stat.isFile() || stat.size <= 0) return null;
    if (basename(real).toLowerCase().endsWith(".exe") && !hasExecutableHeader(real)) return null;
    return real;
  } catch {
    return null;
  }
}

function allowedExecutableNamesFor(app: LinkApp): readonly string[] {
  const names: string[] = [];
  const official = OFFICIAL_EXECUTABLES[app];
  if (typeof official === "string" && official.length > 0) names.push(official);
  if (isAcpApp(app)) {
    for (const name of ACP_CLI_EXECUTABLES[app]) {
      if (typeof name === "string" && name.length > 0) names.push(name);
    }
  }
  return names;
}

function executableNameAllowed(app: LinkApp, filePath: string): boolean {
  const lower = basename(filePath).toLowerCase();
  return allowedExecutableNamesFor(app).some((name) => name.toLowerCase() === lower);
}

interface VerifiedLocationProof {
  readonly app: LinkApp;
  readonly installDir?: string;
  readonly executable?: string;
  readonly dataDir?: string;
}

interface PendingLocationCandidate {
  readonly app: LinkApp;
  readonly executable?: string;
  readonly installDir?: string;
  readonly dataDir?: string;
  readonly selectionKey: string;
}

function selectionKeyOf(app: LinkApp, selection: LinkAppSelection | undefined): string {
  return JSON.stringify([
    app,
    selection?.installDir ?? null,
    selection?.dataDir ?? null,
  ]);
}

function isAcpApp(app: LinkApp): app is AcpLinkApp {
  return (ACP_LINK_APPS as readonly string[]).includes(app);
}

function errorTextOf(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return typeof error === "string" ? error : "";
}

/** Canonical configuration-domain path: realpath when present, no trailing separator, Windows lowercased. */
function canonicalDomainPath(raw: string): string {
  let real = raw;
  try {
    real = realpathSync.native(raw);
  } catch {
    real = resolve(raw);
  }
  real = real.replace(/[\\/]+$/, "");
  if (real.length === 0) real = resolve(raw);
  return process.platform === "win32" ? real.toLowerCase() : real;
}

function defaultAccountDirFor(app: AcpLinkApp): string | null {
  try {
    const home = homedir();
    if (app === "antigravity") {
      const env = process.env.ANTIGRAVITY_HOME;
      return typeof env === "string" && env.trim().length > 0 ? env.trim() : join(home, ".gemini", "antigravity");
    }
    if (app === "workbuddy") {
      const env = process.env.WORKBUDDY_HOME;
      return typeof env === "string" && env.trim().length > 0 ? env.trim() : join(home, ".workbuddy");
    }
    return join(home, ".zcode");
  } catch {
    return null;
  }
}

function acpProfileIdFor(app: AcpLinkApp, accountDir: string): string {
  return `acpp_${sha256Hex(`acp-profile\0${app}\0${accountDir}`).slice(0, 40)}`;
}

function systemUserName(): string {
  try {
    const info = userInfo();
    if (info && typeof info.username === "string" && info.username.length > 0) return info.username;
  } catch {
    /* fall through to environment */
  }
  const env = process.env.USERNAME ?? process.env.USER ?? "";
  return typeof env === "string" && env.trim().length > 0 ? env.trim() : "local-user";
}

function acpAccountRefFor(app: AcpLinkApp, accountDir: string): string {
  return `acct_${sha256Hex(`${app}\0${accountDir}\0${systemUserName()}`).slice(0, 32)}`;
}

function acpFingerprintFor(
  app: AcpLinkApp,
  profileId: string,
  workspace: string,
  accountRef: string,
  agentName: string,
  agentVersion: string,
): string {
  return `acpf_${sha256Hex(`${app}\0${profileId}\0${workspace}\0${accountRef}\0${agentName}@${agentVersion}`).slice(0, 40)}`;
}

function acpLaunchKeyFor(app: AcpLinkApp, profileId: string, workspace: string): string {
  return `acp-link:${sha256Hex(`acp-launch\0${app}\0${profileId}\0${pathKey(workspace)}`).slice(0, 32)}`;
}

function snapshotCapabilities(raw: unknown): LinkCapabilities | null {
  if (!isRecord(raw) || !isRecord(raw.tiers)) return null;
  for (const key of ["create", "resume", "context", "observe"] as const) {
    if (typeof raw[key] !== "boolean") return null;
  }
  const tiers = raw.tiers;
  const readTier = (tier: LinkTier): LinkEvidence => {
    const value = tiers[tier];
    return typeof value === "string" && Object.prototype.hasOwnProperty.call(ACP_EVIDENCE_LABEL, value)
      ? (value as LinkEvidence)
      : "unknown";
  };
  const capabilities: LinkCapabilities = {
    tiers: {
      sidebar: readTier("sidebar"),
      background: readTier("background"),
      task: readTier("task"),
      connector: readTier("connector"),
    },
    create: raw.create as boolean,
    resume: raw.resume as boolean,
    context: raw.context as boolean,
    observe: raw.observe as boolean,
  };
  if (Array.isArray(raw.models) && raw.models.every((model) => typeof model === "string")) {
    capabilities.models = [...(raw.models as string[])];
  }
  return capabilities;
}

async function awaitDriverReady(driver: LinkDriver): Promise<void> {
  const ready = (driver as unknown as { ready?: unknown }).ready;
  if (typeof ready === "function") await (ready as () => Promise<void>).call(driver);
}

function missingAcpLaunchMessage(app: AcpLinkApp): string {
  if (isLocalConnectorApp(app)) return localConnectorUnconfiguredReason(app);
  return "未找到已验证的 ACP 启动入口：请确认官方 agy.exe 已安装并位于 PATH，或显式配置入口后再核验。";
}

/** Validate a trusted ACP launch: absolute real file, reject-only policy, cwd equals workspace. */
function prepareAcpLaunch(app: AcpLinkApp, workspace: string, raw: unknown): AcpLaunch {
  if (!isRecord(raw)) throw new Error(`ACP 启动入口配置无效（${ACP_DISPLAY_NAMES[app]}）。`);
  const commandRaw = raw.command;
  if (
    typeof commandRaw !== "string" ||
    commandRaw.length === 0 ||
    !isAbsolute(commandRaw) ||
    !isAgentLinkLocalPath(commandRaw)
  ) {
    throw new Error("ACP 启动入口必须是本机绝对路径。");
  }
  if (raw.permissionPolicy !== "reject") {
    throw new Error("ACP 启动入口必须使用拒绝权限策略（permissionPolicy=reject）。");
  }
  const cwdRaw = raw.cwd;
  if (typeof cwdRaw !== "string" || !isAbsolute(cwdRaw) || pathKey(cwdRaw) !== pathKey(workspace)) {
    throw new Error("ACP 启动工作目录必须等于已核验的工作区。");
  }
  let realCommand: string;
  try {
    realCommand = realpathSync.native(commandRaw);
  } catch {
    throw new Error("ACP 启动入口文件不存在。");
  }
  if (!isAgentLinkLocalPath(realCommand)) throw new Error("ACP 启动入口必须是本机文件。");
  const verifiedCommand = existingExecutableFile(realCommand);
  if (verifiedCommand === null) throw new Error("ACP 启动入口不是有效的可执行文件。");
  const args: string[] = [];
  if (raw.args !== undefined) {
    if (!Array.isArray(raw.args) || !raw.args.every((arg) => typeof arg === "string")) {
      throw new Error("ACP 启动参数格式无效。");
    }
    args.push(...(raw.args as string[]));
  }
  const env: NodeJS.ProcessEnv = {};
  if (isRecord(raw.env)) {
    for (const [key, value] of Object.entries(raw.env)) {
      if (typeof value === "string") env[key] = value;
    }
  }
  const launch: AcpLaunch = { command: verifiedCommand, args, cwd: workspace, permissionPolicy: "reject", env };
  if (typeof raw.key === "string" && raw.key.length > 0) launch.key = raw.key;
  return launch;
}

/** Official antigravity CLI candidate paths from trusted host locations (never request input). */
function trustedAntigravityCliPaths(): string[] {
  const names = process.platform === "win32" ? ["agy.exe"] : ["agy"];
  const candidates: string[] = [];
  if (process.platform === "win32") {
    const localAppData = typeof process.env.LOCALAPPDATA === "string" ? process.env.LOCALAPPDATA.trim() : "";
    if (localAppData.length > 0 && isAbsolute(localAppData) && isAgentLinkLocalPath(localAppData)) {
      const defaultCli = join(localAppData, "agy", "bin", "agy.exe");
      if (basename(defaultCli).toLowerCase() === "agy.exe") candidates.push(defaultCli);
    }
  }
  const pathValue = typeof process.env.PATH === "string" ? process.env.PATH : "";
  for (const entry of pathValue.split(delimiter)) {
    const dir = entry.trim().replace(/^"(.*)"$/, "$1");
    if (dir.length === 0 || !isAbsolute(dir) || !isAgentLinkLocalPath(dir)) continue;
    for (const name of names) candidates.push(join(dir, name));
  }
  return candidates;
}

function trustedAntigravityCliExecutable(): string | null {
  for (const candidate of trustedAntigravityCliPaths()) {
    try {
      const real = realpathSync.native(candidate);
      if (!isAgentLinkLocalPath(real)) continue;
      const verified = existingExecutableFile(real);
      if (verified !== null) return verified;
    } catch {
      /* try the next candidate */
    }
  }
  return null;
}

/**
 * Production default: only the verified antigravity CLI (`agy acp`) is auto-resolved from the
 * trusted official locations. A caller-supplied candidate directory is deliberately never used
 * to construct the launch command; `prepareAcpDriverSetup` only accepts a candidate that the
 * trusted resolution actually selected.
 */
function defaultAcpLaunchFor(app: AcpLinkApp, context: AcpLaunchResolverContext): AcpLaunch | null {
  if (app !== "antigravity") return null;
  const verified = trustedAntigravityCliExecutable();
  if (verified === null) return null;
  return { command: verified, args: ["acp"], cwd: context.workspace, permissionPolicy: "reject" };
}

/** Current desktop host executable, or null under a command-line Node host. */
function currentDesktopHostExecutable(): string | null {
  const real = existingExecutableFile(process.execPath);
  if (real === null) return null;
  if (basename(real).toLowerCase() !== OFFICIAL_EXECUTABLES.dsh.toLowerCase()) return null;
  return real;
}

/* ----------------------------------------------------------------------------------------- */
/* Cross-device bridge configuration helpers                                                 */
/* ----------------------------------------------------------------------------------------- */

const REMOTE_BRIDGES_ENV_KEY = "AGENT_LINK_REMOTE_BRIDGES_JSON";
const REMOTE_LAUNCH_APPS = ["antigravity", "workbuddy", "zcode"] as const;

function normalizeRemoteLaunchConfig(raw: unknown): RemoteBridgeDeviceConfig["launchMap"] {
  if (!isRecord(raw)) return undefined;
  const out: Record<string, { command: string; args?: string[]; env?: Record<string, string> }> = {};
  for (const app of REMOTE_LAUNCH_APPS) {
    const entry = raw[app];
    if (!isRecord(entry)) continue;
    if (typeof entry.command !== "string" || entry.command.length === 0) continue;
    const launch: { command: string; args?: string[]; env?: Record<string, string> } = { command: entry.command };
    if (Array.isArray(entry.args) && entry.args.every((arg) => typeof arg === "string")) {
      launch.args = [...(entry.args as string[])];
    }
    if (isRecord(entry.env)) {
      const env: Record<string, string> = {};
      for (const [key, value] of Object.entries(entry.env)) {
        if (typeof value === "string") env[key] = value;
      }
      launch.env = env;
    }
    out[app] = launch;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeRemoteBridgeConfig(raw: unknown): RemoteBridgeDeviceConfig | null {
  if (!isRecord(raw)) return null;
  const deviceId = typeof raw.deviceId === "string" ? raw.deviceId : "";
  if (deviceId.length === 0 || deviceId === "local" || !DEVICE_ID_RE.test(deviceId)) return null;
  const sshRaw = raw.ssh;
  if (!isRecord(sshRaw)) return null;
  const host = typeof sshRaw.host === "string" ? sshRaw.host.trim() : "";
  const sshUser = typeof sshRaw.sshUser === "string" ? sshRaw.sshUser.trim() : "";
  const nodeId = typeof sshRaw.nodeId === "string" ? sshRaw.nodeId.trim() : "";
  const port = sshRaw.port;
  if (host.length === 0 || sshUser.length === 0 || nodeId.length === 0) return null;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  const nodeExe = typeof raw.nodeExe === "string" ? raw.nodeExe : "";
  if (nodeExe.length === 0) return null;
  const config: {
    deviceId: string;
    label?: string;
    ssh: { host: string; sshUser: string; port: number; nodeId: string };
    nodeExe: string;
    dshSource?: string;
    codexHome?: string;
    codexExecutable?: string;
    launchMap?: RemoteBridgeDeviceConfig["launchMap"];
    dshTunnel?: { remotePort: number; token: string; profileId?: string; webLaunchToken?: string };
    defaultWorkspace?: string;
  } = {
    deviceId,
    ssh: { host, sshUser, port, nodeId },
    nodeExe,
  };
  if (typeof raw.label === "string" && raw.label.trim().length > 0) config.label = raw.label.trim();
  if (typeof raw.dshSource === "string" && raw.dshSource.length > 0) config.dshSource = raw.dshSource;
  if (typeof raw.codexHome === "string" && raw.codexHome.length > 0) config.codexHome = raw.codexHome;
  if (typeof raw.codexExecutable === "string" && raw.codexExecutable.length > 0) config.codexExecutable = raw.codexExecutable;
  const launchMap = normalizeRemoteLaunchConfig(raw.launchMap);
  if (launchMap !== undefined) config.launchMap = launchMap;
  if (isRecord(raw.dshTunnel)) {
    const tunnelPort = raw.dshTunnel.remotePort;
    const tunnelToken = raw.dshTunnel.token;
    if (
      typeof tunnelPort === "number"
      && Number.isInteger(tunnelPort)
      && tunnelPort >= 1
      && tunnelPort <= 65535
      && typeof tunnelToken === "string"
      && tunnelToken.length > 0
    ) {
      const rawConfig = raw;
      Object.defineProperty(config, "dshTunnel", {
        enumerable: true,
        configurable: true,
        get() {
          const current = rawConfig.dshTunnel;
          if (!isRecord(current)) return undefined;
          const view: { remotePort: number; token: string; profileId?: string; webLaunchToken?: string } = {
            remotePort: current.remotePort as number,
            token: current.token as string,
          };
          if (typeof current.profileId === "string" && current.profileId.length > 0) {
            view.profileId = current.profileId;
          }
          if (typeof current.webLaunchToken === "string") {
            view.webLaunchToken = current.webLaunchToken;
          }
          return view;
        },
      });
    }
  }
  if (typeof raw.defaultWorkspace === "string" && raw.defaultWorkspace.length > 0) {
    config.defaultWorkspace = raw.defaultWorkspace;
  }
  return config;
}

function parseRemoteBridgesEnv(raw: string): RemoteBridgeDeviceConfig[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: RemoteBridgeDeviceConfig[] = [];
  for (const item of parsed) {
    const config = sanitizeRemoteBridgeConfig(item);
    if (config !== null) out.push(config);
  }
  return out;
}

function remoteSshTargetOf(config: RemoteBridgeDeviceConfig): RemoteSshTarget {
  return {
    nodeId: config.ssh.nodeId,
    host: config.ssh.host,
    sshUser: config.ssh.sshUser,
    port: config.ssh.port,
  };
}

function headerValueOf(headers: Readonly<Record<string, string>>, name: string): string | null {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted && typeof value === "string") return value;
  }
  return null;
}

function constantTimeTokenMatches(actual: string | null, expected: string): boolean {
  if (typeof actual !== "string") return false;
  const left = Buffer.from(actual, "utf8");
  const right = Buffer.from(expected, "utf8");
  if (left.length !== right.length) return false;
  try {
    return timingSafeEqual(left, right);
  } catch {
    return false;
  }
}

function isBridgeTransportError(error: unknown): boolean {
  if (!isRecord(error) || typeof error.code !== "string") return false;
  return error.code.startsWith("BRIDGE_");
}

/** Auth/session failures of the isolated-host tunnel that must invalidate cached verification. */
function isRemoteTunnelAuthError(error: unknown): boolean {
  if (!isRecord(error)) return false;
  const code = typeof error.code === "string" ? error.code.trim().toUpperCase() : "";
  if (
    code.startsWith("WEB_LOGIN_")
    || code === "TUNNEL_AUTH_REJECTED"
    || code === "UNAUTHORIZED"
    || code === "AUTH"
    || code === "AGENT_LINK_UNAUTHORIZED"
  ) {
    return true;
  }
  const status = typeof error.status === "number" ? error.status : undefined;
  return status === 401 || status === 403;
}

/* ----------------------------------------------------------------------------------------- */
/* Assembly factory                                                                          */
/* ----------------------------------------------------------------------------------------- */

export function createAgentLinkHostAssembly(options: AgentLinkHostAssemblyOptions): AgentLinkHostAssembly {
  if (!isRecord(options) || !options.controlDb || !options.engine) {
    throw new TypeError("createAgentLinkHostAssembly 需要 controlDb 与 engine。");
  }
  const controlDb = options.controlDb;
  const ctx = options.ctx;
  const mirror = options.mirror ?? createAgentLinkMirror(controlDb);
  const localConnectors = createLocalConnectorRegistry(options.localConnectors);
  const nowIso = options.now ?? (() => new Date().toISOString());
  const staleTime = (): string => {
    try {
      const value = nowIso();
      return typeof value === "string" && value.length > 0 ? value : new Date().toISOString();
    } catch {
      return new Date().toISOString();
    }
  };
  const currentTimeMs = (): number => {
    const parsed = Date.parse(staleTime());
    return Number.isFinite(parsed) ? parsed : Date.now();
  };
  const warn = (message: string): void => {
    try {
      ctx.logger?.warn?.(message);
    } catch {
      /* logging must never break teardown or a request */
    }
  };

  /* ---------------------------- injected local ports -------------------------------- */

  const injectedLocalPorts = new Map<LocalPortApp, LocalPort>();
  const injectedLocalPortClosed = new Map<LocalPortApp, () => boolean>();
  const injectedLocalPortRoots = new Map<LocalPortApp, string>();
  const localPortClosedApps = new Set<LocalPortApp>();
  let hostDisposeRequested = false;
  let localPortsSource: unknown;
  try {
    localPortsSource = options.localPorts;
  } catch {
    localPortsSource = undefined;
  }
  if (isRecord(localPortsSource)) {
    for (const app of LOCAL_PORT_APPS) {
      try {
        const rawPort = localPortsSource[app];
        if (rawPort === undefined || rawPort === null) continue;
        if (!isRecord(rawPort)) {
          warn(`[dsh-superfish] agent-link ignored an invalid local port entry (${app})`);
          continue;
        }
        const probeFn = rawPort.probe;
        const currentFn = rawPort.current;
        const identityFn = rawPort.readIdentity;
        // Prefer the frozen workbuddyInvite hook. Concrete WorkBuddyLocalPort currently
        // exposes the same owner-only method as `invite(workspace)`; accept that exact method
        // as a compatibility alias, never any status/detail/reason field.
        const invitePrimary = rawPort.workbuddyInvite;
        const inviteFn = invitePrimary !== undefined
          ? invitePrimary
          : app === "workbuddy"
            ? rawPort.invite
            : undefined;
        const openFn = rawPort.open;
        const closeFn = rawPort.close;
        if (
          typeof probeFn !== "function"
          || typeof currentFn !== "function"
          || typeof openFn !== "function"
          || typeof closeFn !== "function"
        ) {
          warn(`[dsh-superfish] agent-link ignored an incomplete local port entry (${app})`);
          continue;
        }
        let rawRoot: unknown;
        try {
          rawRoot = rawPort.root;
        } catch {
          rawRoot = undefined;
        }
        // Keep the host-provided isolated root for launch-arg setup only. It is never added to
        // probe results, catalog details, diagnostics or logs, and never replaces wrapper fields.
        if (typeof rawRoot === "string" && rawRoot.length > 0) {
          injectedLocalPortRoots.set(app, rawRoot);
        }
        const bound = rawPort;
        const probe = probeFn as LocalPort["probe"];
        const current = currentFn as LocalPort["current"];
        const open = openFn as LocalPort["open"];
        const close = closeFn as LocalPort["close"];
        const readIdentity = typeof identityFn === "function"
          ? (identityFn as NonNullable<LocalPort["readIdentity"]>)
          : undefined;
        const workbuddyInvite = typeof inviteFn === "function"
          ? (inviteFn as NonNullable<LocalPort["workbuddyInvite"]>)
          : undefined;
        injectedLocalPorts.set(app, {
          probe: (workspace) => probe.call(bound, workspace),
          current: (workspace) => current.call(bound, workspace),
          ...(readIdentity !== undefined
            ? { readIdentity: (workspace) => readIdentity.call(bound, workspace) }
            : {}),
          ...(workbuddyInvite !== undefined
            ? { workbuddyInvite: (workspace) => workbuddyInvite.call(bound, workspace) }
            : {}),
          open: (scope, expectedFingerprint) => open.call(bound, scope, expectedFingerprint),
          close: () => close.call(bound),
        });
        injectedLocalPortClosed.set(app, () => {
          try {
            return bound.closed === true;
          } catch {
            return true;
          }
        });
      } catch {
        warn(`[dsh-superfish] agent-link ignored an unreadable local port entry (${app})`);
      }
    }
  }

  /* ------------------------- cross-device bridge configuration ----------------------- */

  const configuredRemoteBridges = new Map<string, RemoteBridgeDeviceConfig>();
  const envBridgesRaw = typeof process.env[REMOTE_BRIDGES_ENV_KEY] === "string" ? process.env[REMOTE_BRIDGES_ENV_KEY] as string : "";
  if (envBridgesRaw.trim().length > 0) {
    try {
      const parsedRaw = JSON.parse(envBridgesRaw) as unknown;
      if (!Array.isArray(parsedRaw)) {
        warn("[dsh-superfish] agent-link remote bridge configuration is not a list");
      } else {
        for (const config of parseRemoteBridgesEnv(envBridgesRaw)) configuredRemoteBridges.set(config.deviceId, config);
      }
    } catch {
      warn("[dsh-superfish] agent-link remote bridge configuration could not be parsed");
    }
  }
  if (Array.isArray(options.remoteBridges)) {
    for (const item of options.remoteBridges) {
      const config = sanitizeRemoteBridgeConfig(item);
      if (config === null) {
        warn("[dsh-superfish] agent-link ignored an invalid remote bridge configuration entry");
        continue;
      }
      configuredRemoteBridges.set(config.deviceId, config);
    }
  }

  const bridgeTokenSource = options.bridgeToken !== undefined
    ? options.bridgeToken
    : process.env.SUPERFISH_AGENT_LINK_BRIDGE_TOKEN;
  const bridgeToken = typeof bridgeTokenSource === "string" && bridgeTokenSource.length >= 32 ? bridgeTokenSource : null;
  const bridgeProfileSource = options.bridgeProfileId !== undefined
    ? options.bridgeProfileId
    : process.env.SUPERFISH_AGENT_LINK_BRIDGE_PROFILE_ID;
  const bridgeProfileId = typeof bridgeProfileSource === "string" && bridgeProfileSource.trim().length > 0
    ? bridgeProfileSource.trim()
    : dshProfileFingerprint();
  const bridgeDshDrivers = new Map<string, LinkDriver>();

  /* --------------------------------- settings KV ------------------------------------- */

  function readSettingJson(key: string): unknown {
    try {
      const row = controlDb.prepare("SELECT value_json FROM sf_settings_kv WHERE key = ?").get(key);
      if (!isRecord(row)) return null;
      const raw = row.value_json;
      if (typeof raw !== "string" || raw.length === 0) return null;
      return JSON.parse(raw) as unknown;
    } catch {
      return null;
    }
  }

  function writeSettingJson(key: string, value: unknown): void {
    controlDb
      .prepare(
        `INSERT INTO sf_settings_kv (key, value_json, updated_at, updated_by)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at,
           updated_by = excluded.updated_by`,
      )
      .run(key, JSON.stringify(value), staleTime(), SETTINGS_WRITER);
  }

  function loadSelections(): AgentLinkSelections {
    const raw = readSettingJson(SELECTIONS_KEY);
    if (!isRecord(raw)) return {};
    const out: AgentLinkSelections = {};
    for (const app of Object.keys(raw) as LinkApp[]) {
      const entry = raw[app];
      if (!isRecord(entry)) continue;
      const selection: LinkAppSelection = {};
      if (typeof entry.installDir === "string" && entry.installDir.length > 0) selection.installDir = entry.installDir;
      if (typeof entry.dataDir === "string" && entry.dataDir.length > 0) selection.dataDir = entry.dataDir;
      if (selection.installDir !== undefined || selection.dataDir !== undefined) out[app] = selection;
    }
    return out;
  }

  function saveSelections(next: AgentLinkSelections): void {
    const value = isRecord(next) ? next : {};
    writeSettingJson(SELECTIONS_KEY, value);
    try {
      const proofs = readLocationProofs();
      let changed = false;
      for (const app of ALL_LINK_APPS) {
        if (!isRecord(value[app]) && proofs[app] !== undefined) {
          delete proofs[app];
          changed = true;
        }
      }
      if (changed) writeSettingJson(LOCATION_PROOF_KEY, proofs);
    } catch {
      /* proof cleanup is best-effort; the selection record itself was already written */
    }
  }

  /* --------------------------------- verified location proofs ------------------------- */

  function readLocationProofs(): Partial<Record<LinkApp, VerifiedLocationProof>> {
    const raw = readSettingJson(LOCATION_PROOF_KEY);
    if (!isRecord(raw)) return {};
    const out: Partial<Record<LinkApp, VerifiedLocationProof>> = {};
    for (const app of ALL_LINK_APPS) {
      const entry = raw[app];
      if (!isRecord(entry)) continue;
      const proof: {
        app: LinkApp;
        installDir?: string;
        executable?: string;
        dataDir?: string;
      } = { app };
      if (typeof entry.installDir === "string" && entry.installDir.length > 0) proof.installDir = entry.installDir;
      if (typeof entry.executable === "string" && entry.executable.length > 0) proof.executable = entry.executable;
      if (typeof entry.dataDir === "string" && entry.dataDir.length > 0) proof.dataDir = entry.dataDir;
      if (proof.installDir !== undefined || proof.executable !== undefined || proof.dataDir !== undefined) {
        out[app] = proof;
      }
    }
    return out;
  }

  function storeLocationProof(app: LinkApp, selection: LinkAppSelection, proof: VerifiedLocationProof): void {
    try {
      const proofs = readLocationProofs();
      const next: VerifiedLocationProof = { app };
      const installDir = proof.installDir ?? (selection.installDir !== undefined
        ? existingDirectory(selection.installDir) ?? undefined
        : undefined);
      const dataDir = proof.dataDir ?? (selection.dataDir !== undefined
        ? existingDirectory(selection.dataDir) ?? undefined
        : undefined);
      if (installDir !== undefined) (next as { installDir?: string }).installDir = installDir;
      if (typeof proof.executable === "string" && proof.executable.length > 0) {
        (next as { executable?: string }).executable = proof.executable;
      }
      if (dataDir !== undefined) (next as { dataDir?: string }).dataDir = dataDir;
      proofs[app] = next;
      writeSettingJson(LOCATION_PROOF_KEY, proofs);
    } catch {
      warn("[dsh-superfish] agent-link verified location proof could not be persisted");
    }
  }

  /* --------------------------------- dsh tombstones ---------------------------------- */

  function tombstoneKey(nativeId: string): string {
    return `${TOMBSTONE_PREFIX}${encodeURIComponent(nativeId)}`;
  }

  function recordDshTombstones(rawIds: unknown): void {
    if (!Array.isArray(rawIds)) return;
    for (const rawId of rawIds) {
      if (typeof rawId !== "string" || rawId.length === 0) continue;
      try {
        writeSettingJson(tombstoneKey(rawId), { deletedAt: staleTime() });
      } catch {
        /* best-effort: a failed tombstone write must never break the host event bus */
      }
    }
  }

  function isDshTombstoned(nativeId: string): boolean {
    if (typeof nativeId !== "string" || nativeId.length === 0) return false;
    const value = readSettingJson(tombstoneKey(nativeId));
    return isRecord(value) && typeof value.deletedAt === "string";
  }

  /* --------------------------------- scope fingerprints ------------------------------ */

  function fingerprintSettingKey(scope: Pick<LinkScope, "deviceId" | "app" | "profileId" | "workspace">): string {
    return `${FINGERPRINT_PREFIX}${sha256Hex(scopeKey(scope))}`;
  }

  interface StoredFingerprintRecord {
    fingerprint: string;
    connectorApp?: string;
    connectorProfileId?: string;
    connectorConfigDigest?: string;
  }

  function readStoredFingerprintRecord(scope: LinkScope): StoredFingerprintRecord | null {
    const value = readSettingJson(fingerprintSettingKey(scope));
    if (!isRecord(value) || !isTrustedLinkFingerprint(value.fingerprint)) return null;
    const record: StoredFingerprintRecord = { fingerprint: value.fingerprint };
    if (typeof value.connectorApp === "string") record.connectorApp = value.connectorApp;
    if (typeof value.connectorProfileId === "string") record.connectorProfileId = value.connectorProfileId;
    if (typeof value.connectorConfigDigest === "string") record.connectorConfigDigest = value.connectorConfigDigest;
    return record;
  }

  function readStoredFingerprint(scope: LinkScope): string | null {
    return readStoredFingerprintRecord(scope)?.fingerprint ?? null;
  }

  function deleteStoredFingerprint(scope: LinkScope): void {
    try {
      controlDb.prepare("DELETE FROM sf_settings_kv WHERE key = ?").run(fingerprintSettingKey(scope));
    } catch {
      /* stale proof cleanup is best effort; callers still fail closed */
    }
  }

  function storeFingerprint(
    scope: LinkScope,
    fingerprint: string,
    meta?: {
      readonly connectorApp?: LocalConnectorApp;
      readonly connectorProfileId?: string;
      readonly connectorConfigDigest?: string;
    },
  ): void {
    if (!isTrustedLinkFingerprint(fingerprint)) return;
    try {
      const value: Record<string, unknown> = { fingerprint };
      if (meta?.connectorApp !== undefined) value.connectorApp = meta.connectorApp;
      if (meta?.connectorProfileId !== undefined) value.connectorProfileId = meta.connectorProfileId;
      if (meta?.connectorConfigDigest !== undefined) value.connectorConfigDigest = meta.connectorConfigDigest;
      writeSettingJson(fingerprintSettingKey(scope), value);
    } catch {
      warn("[dsh-superfish] agent-link fingerprint baseline could not be persisted");
    }
  }

  /**
   * A local connector proof is valid only while the trusted registration still evaluates to
   * the same service/configuration-domain digest and profile id. A cancelled or replaced
   * registration must never reuse the old proof.
   */
  function connectorStoredProof(
    app: LocalConnectorApp,
    scope: LinkScope,
  ): { readonly connector: NormalizedLocalConnector; readonly record: StoredFingerprintRecord } | null {
    if (!isRecord(scope) || scope.app !== app || scope.deviceId !== "local") return null;
    const evaluation = localConnectors.evaluate(app);
    if (evaluation.state !== "ready" || evaluation.connector === undefined) return null;
    if (scope.profileId !== localConnectors.profileIdFor(evaluation.connector)) return null;
    const record = readStoredFingerprintRecord(scope);
    if (
      record === null
      || record.connectorApp !== app
      || record.connectorProfileId !== scope.profileId
      || record.connectorConfigDigest !== localConnectors.configDigestOf(evaluation.connector)
    ) return null;
    return { connector: evaluation.connector, record };
  }

  /**
   * Boot-time hygiene: drop persisted connector proofs whose registration was cancelled,
   * replaced or no longer verifies. The row carries only opaque hashes and connector
   * metadata; no executable/workspace plaintext is stored.
   */
  function sweepStaleConnectorProofs(): void {
    try {
      const rows = controlDb
        .prepare("SELECT key, value_json FROM sf_settings_kv WHERE key LIKE 'agent_link_fp:%'")
        .all();
      if (!Array.isArray(rows)) return;
      for (const row of rows) {
        if (!isRecord(row) || typeof row.key !== "string" || typeof row.value_json !== "string") continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(row.value_json) as unknown;
        } catch {
          continue;
        }
        if (!isRecord(parsed) || !isLocalConnectorApp(parsed.connectorApp)) continue;
        const app = parsed.connectorApp;
        const evaluation = localConnectors.evaluate(app);
        const valid = evaluation.state === "ready"
          && evaluation.connector !== undefined
          && parsed.connectorConfigDigest === localConnectors.configDigestOf(evaluation.connector)
          && parsed.connectorProfileId === localConnectors.profileIdFor(evaluation.connector);
        if (!valid) {
          controlDb.prepare("DELETE FROM sf_settings_kv WHERE key = ?").run(row.key);
        }
      }
    } catch {
      warn("[dsh-superfish] agent-link stale connector proof sweep skipped");
    }
  }

  sweepStaleConnectorProofs();

  /* ------------------------------- local port helpers -------------------------------- */

  /**
   * Route guard for the host-injected local ports. An explicit legacy connector registration
   * (ready or restricted) always wins, and any saved/entered location selection keeps the app
   * on the legacy path so the two domains can never be silently mixed.
   */
  function localPortRouteActive(app: LocalConnectorApp, selections?: AgentLinkSelections): boolean {
    if (!injectedLocalPorts.has(app)) return false;
    if (localConnectors.evaluate(app).state !== "unconfigured") return false;
    let activeSelections: AgentLinkSelections;
    try {
      activeSelections = selections ?? loadSelections();
    } catch {
      return false;
    }
    return activeSelections[app] === undefined;
  }

  type LocalPortCurrentRead =
    | { readonly kind: "entry"; readonly entry: LocalEntry }
    | { readonly kind: "absent" }
    | { readonly kind: "invalid" };

  /**
   * Distinguish a clean null (not currently waiting) from an unreadable/malformed current()
   * result. Identity fallback is allowed only after a clean null, never after a broken read.
   */
  function readLocalPortCurrent(app: LocalConnectorApp, workspace: string): LocalPortCurrentRead {
    const port = injectedLocalPorts.get(app);
    if (!port) return { kind: "invalid" };
    try {
      const raw = port.current(workspace);
      if (consumeUnusableThenable(raw)) return { kind: "invalid" };
      if (raw === null) return { kind: "absent" };
      const entry = sanitizeLocalEntry(raw);
      return entry !== null ? { kind: "entry", entry } : { kind: "invalid" };
    } catch {
      return { kind: "invalid" };
    }
  }

  /** Synchronous, side-effect-free snapshot of the port's current evidence for one workspace. */
  function readCurrentLocalPortEntry(app: LocalConnectorApp, workspace: string): LocalEntry | null {
    const read = readLocalPortCurrent(app, workspace);
    return read.kind === "entry" ? read.entry : null;
  }

  /**
   * Identity-only evidence for an already-bound workspace. This is intentionally NOT used by
   * probe/open/unbound listing/verified-state validity: a non-null identity says nothing about
   * current waiting readiness and must never be presented as a usable channel.
   */
  function readLocalPortIdentity(app: LocalConnectorApp, workspace: string): LocalEntry | null {
    const port = injectedLocalPorts.get(app);
    if (!port || typeof port.readIdentity !== "function") return null;
    try {
      const raw = port.readIdentity(workspace);
      if (consumeUnusableThenable(raw)) return null;
      return sanitizeLocalIdentity(raw);
    } catch {
      return null;
    }
  }

  /**
   * Explicit user-triggered verification through an injected port. The port may supply a
   * concise Chinese failure reason, but raw exceptions/stacks and one-time codes are never
   * forwarded. A probe is
   * accepted only when the synchronous current() snapshot immediately confirms the exact same
   * profileId, fingerprint and capabilities.
   */
  async function verifyLocalPortApp(
    app: LocalConnectorApp,
    workspace: string,
    port: LocalPort,
  ): Promise<LinkVerifiedApp> {
    const displayName = ACP_DISPLAY_NAMES[app];
    let raw: unknown;
    try {
      raw = await port.probe(workspace);
    } catch (error) {
      throw new Error(safeLocalPortFailureReason(
        error,
        `${displayName} 本机连接通道探测失败，请确认应用已启动并完成授权后重试。`,
      ));
    }
    if (raw === null || raw === undefined) {
      throw new Error(
        `${displayName} 本机连接通道未发现可用状态，请确认应用已启动、当前工作区正确并已完成配对或授权后重试。`,
      );
    }
    const inspected = inspectLocalEntry(raw);
    if (!inspected.ok) {
      throw new Error(`${displayName} 本机连接通道握手结果无效：${inspected.reason}未标记为已核验。`);
    }
    const entry = inspected.entry;
    const current = readCurrentLocalPortEntry(app, workspace);
    if (current === null) {
      throw new Error(`${displayName} 本机连接通道握手后未能保持可用状态（current 查询为空），请重新探测。`);
    }
    if (current.profileId !== entry.profileId || current.fingerprint !== entry.fingerprint) {
      throw new Error(`${displayName} 本机连接通道探测结果与当前只读状态不一致，已拒绝标记为可用。`);
    }
    if (!sameLocalCapabilities(current.capabilities, entry.capabilities)) {
      throw new Error(`${displayName} 本机连接通道探测与当前只读能力不一致，已拒绝标记为可用。`);
    }
    return {
      scope: { app, deviceId: "local", profileId: entry.profileId, workspace },
      capabilities: entry.capabilities,
      fingerprint: entry.fingerprint,
    };
  }

  /* --------------------------------- host session helpers ---------------------------- */

  type HostSessionLookup =
    | { readonly kind: "none" }
    | { readonly kind: "session"; readonly session: SessionView }
    | { readonly kind: "unavailable" };

  function lookupHostSessionByUid(sessionUid: string): HostSessionLookup {
    if (typeof sessionUid !== "string" || sessionUid.length === 0) return { kind: "unavailable" };
    let result: ReturnType<AgentLinkHostEngine["getSessionByUid"]>;
    try {
      result = options.engine.getSessionByUid(sessionUid);
    } catch {
      return { kind: "unavailable" };
    }
    if (consumeUnusableThenable(result)) return { kind: "unavailable" };
    if (!isRecord(result) || result.ok !== true) return { kind: "unavailable" };
    const data = result.data;
    if (data === null) return { kind: "none" };
    if (!isRecord(data)) return { kind: "unavailable" };
    if (
      typeof data.sessionUid !== "string"
      || data.sessionUid.trim().length === 0
      || data.sessionUid !== sessionUid
    ) return { kind: "unavailable" };
    if (data.host !== "dsh") return { kind: "unavailable" };
    if (typeof data.sessionId !== "string" || data.sessionId.length === 0) return { kind: "unavailable" };
    if (
      data.status !== "opening"
      && data.status !== "active"
      && data.status !== "idle"
      && data.status !== "closed"
      && data.status !== "lost"
    ) return { kind: "unavailable" };
    return { kind: "session", session: data as unknown as SessionView };
  }

  function lookupHostSessionByHostId(hostSessionId: string): HostSessionLookup {
    if (typeof hostSessionId !== "string" || hostSessionId.length === 0) return { kind: "unavailable" };
    let result: ReturnType<AgentLinkHostEngine["getSessionByHostId"]>;
    try {
      result = options.engine.getSessionByHostId("dsh", hostSessionId);
    } catch {
      return { kind: "unavailable" };
    }
    if (consumeUnusableThenable(result)) return { kind: "unavailable" };
    if (!isRecord(result) || result.ok !== true) return { kind: "unavailable" };
    const data = result.data;
    if (data === null) return { kind: "none" };
    if (!isRecord(data)) return { kind: "unavailable" };
    if (typeof data.sessionUid !== "string" || data.sessionUid.trim().length === 0) return { kind: "unavailable" };
    if (data.host !== "dsh") return { kind: "unavailable" };
    if (typeof data.sessionId !== "string" || data.sessionId !== hostSessionId) return { kind: "unavailable" };
    if (data.status !== "opening" && data.status !== "active" && data.status !== "idle") return { kind: "unavailable" };
    return { kind: "session", session: data as unknown as SessionView };
  }

  function readHostSessionRow(sessionUid: string): SessionView | null {
    const found = lookupHostSessionByUid(sessionUid);
    return found.kind === "session" ? found.session : null;
  }

  function readHostSessionByHostId(hostSessionId: string): SessionView | null {
    const found = lookupHostSessionByHostId(hostSessionId);
    return found.kind === "session" ? found.session : null;
  }

  function isClosedSession(session: SessionView): boolean {
    return session.status === "closed" || session.status === "lost";
  }

  async function registryWorkspaceDirs(): Promise<string[]> {
    const dirs: string[] = [];
    try {
      const registry = options.getWorkspaceRegistry?.() ?? null;
      if (!registry) return dirs;
      const linkRegistry = registry as unknown as DshLinkWorkspaceRegistryLike;
      if (typeof linkRegistry.list !== "function") return dirs;
      let listed: unknown;
      try {
        listed = await Promise.resolve(linkRegistry.list());
      } catch {
        return dirs;
      }
      if (!Array.isArray(listed)) return dirs;
      for (const item of listed) {
        if (!isRecord(item)) continue;
        if (typeof item.mainDirectory === "string" && item.mainDirectory.trim().length > 0) {
          dirs.push(item.mainDirectory);
          continue;
        }
        const environmentId = typeof item.defaultEnvironmentId === "string" ? item.defaultEnvironmentId : "";
        if (!environmentId) continue;
        try {
          const mainDirectory = linkRegistry.environments?.mainDirectory?.(environmentId);
          if (typeof mainDirectory === "string" && mainDirectory.trim().length > 0) dirs.push(mainDirectory);
        } catch {
          /* try the next listed workspace */
        }
      }
    } catch {
      /* registry unavailable: caller falls back to homedir */
    }
    return dirs;
  }

  async function pickWorkspaceForVerify(sessionUid?: string): Promise<string | null> {
    const candidates: string[] = [];
    if (sessionUid) {
      const session = readHostSessionRow(sessionUid);
      if (session && typeof session.cwd === "string" && session.cwd.length > 0) candidates.push(session.cwd);
    }
    candidates.push(...(await registryWorkspaceDirs()));
    try {
      candidates.push(homedir());
    } catch {
      /* ignore */
    }
    for (const candidate of candidates) {
      const canonical = existingDirectory(candidate);
      if (canonical) return canonical;
    }
    return null;
  }

  /* --------------------------------- authorization ----------------------------------- */

  let service: AgentLinkService;

  function readSharedNotesStrict(sessionUid: string): readonly SharedNoteLike[] {
    // readSharedNotesForContext intentionally swallows read errors and returns []. For note
    // authorization a failed read must reject the send (never silently drop notes), so run the
    // same read through the service directly; a broken database throws to the caller.
    const table = controlDb
      .prepare("SELECT 1 AS found FROM sqlite_master WHERE type='table' AND name='sf_rail_session_notes'")
      .get();
    if (!table) return [];
    const notes = readSharedNotesForContext(controlDb, sessionUid);
    const strict = new SessionNotesService({ db: controlDb }).listSharedNotesForBot(sessionUid);
    return strict.length > 0 ? strict : notes;
  }

  function formatAuthorizedNotes(notes: readonly SharedNoteLike[]): string[] {
    const out: string[] = [];
    let used = 0;
    for (const note of notes.slice(0, SHARED_NOTES_MAX_COUNT)) {
      const title = typeof note.title === "string" ? note.title.trim() : "";
      const body = typeof note.body === "string" ? note.body.trim() : "";
      const line = title.length > 0 ? `${title}：${body}` : body;
      if (line.length === 0) continue;
      const remaining = SHARED_NOTES_MAX_CHARS - used;
      if (remaining <= 0) break;
      if (line.length <= remaining) {
        out.push(line);
        used += line.length + 1;
      } else {
        const cut = line.slice(0, Math.max(0, remaining - 1));
        if (cut.length > 0) out.push(cut);
        break;
      }
    }
    return out;
  }

  /** Source session exists, is not closed, and (for binding-scoped actions) matches the row. */
  function authorizeContext(context: AgentLinkAuthorization): boolean {
    if (!isRecord(context)) return false;
    const sessionUid = typeof context.sessionUid === "string" ? context.sessionUid : "";
    const session = readHostSessionRow(sessionUid);
    if (!session || isClosedSession(session)) return false;
    const scope = context.scope;
    if (!isRecord(scope)) return false;
    // bindExisting inspects a candidate target before saving the new binding row; only the
    // source session liveness applies there (no existing binding may match the new scope).
    if (context.action === "inspect" && context.generation === undefined) return true;
    let binding: AgentLinkBinding | null = null;
    try {
      const rawBinding: unknown = service.getBinding(sessionUid);
      if (consumeUnusableThenable(rawBinding)) return false;
      if (rawBinding === null) {
        binding = null;
      } else if (isRecord(rawBinding)) {
        binding = rawBinding as unknown as AgentLinkBinding;
      } else {
        // undefined (missing result) is malformed, never a confirmed "no binding".
        return false;
      }
    } catch {
      return false;
    }
    if (!binding) return false;
    if (INACTIVE_BINDING_STATUSES.has(binding.status)) return false;
    if (!sameScope(binding, scope)) return false;
    if (binding.mode !== context.mode || binding.tier !== context.tier) return false;
    return true;
  }

  /** Notes are re-authorized on every send: re-read the current shared notes and require the
   *  exact pending array (length, order and every string) to still be authorized right now. */
  function authorizeNotesContext(context: AgentLinkAuthorization, notes?: readonly string[]): boolean {
    if (!authorizeContext(context)) return false;
    const pending = notes ?? context.notes;
    if (!Array.isArray(pending)) return false;
    try {
      const current = formatAuthorizedNotes(readSharedNotesStrict(context.sessionUid));
      if (current.length !== pending.length) return false;
      for (let index = 0; index < current.length; index += 1) {
        if (current[index] !== pending[index]) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  service = new AgentLinkService(controlDb, {
    authorize: authorizeContext,
    authorizeNotes: authorizeNotesContext,
  });

  /* --------------------------------- profile domains --------------------------------- */

  function dshProfileFingerprint(): string {
    return `dshp_${sha256Hex(`dsh-profile\0${pathKey(resolveDshHomeDir())}`).slice(0, 40)}`;
  }

  function codexProfileFingerprint(): string {
    return `cxp_${sha256Hex(`codex-profile\0${pathKey(resolveCodexHome())}`).slice(0, 40)}`;
  }

  function dshDomainFingerprint(): string {
    return `dshf_${sha256Hex(`dsh-domain\0${pathKey(resolveDshHomeDir())}`).slice(0, 40)}`;
  }

  function deriveProfileIdFor(app: LinkApp): string {
    if (app === "dsh") return dshProfileFingerprint();
    if (app === "codex") return codexProfileFingerprint();
    throw codedError("UNSUPPORTED", "该应用尚未接入可信驱动。");
  }

  async function resolveAcpDomain(
    app: AcpLinkApp,
    selections: AgentLinkSelections,
  ): Promise<{ accountDir: string | null; discovery: LinkDiscovery | null }> {
    let discovery: LinkDiscovery | null = null;
    try {
      const list = await discover(selections);
      if (Array.isArray(list)) discovery = list.find((item) => item && item.app === app) ?? null;
    } catch {
      /* metadata unavailable: fall back to the configuration-domain default below */
    }
    const selected = selections[app]?.dataDir;
    if (typeof selected === "string" && selected.length > 0) {
      return { accountDir: canonicalDomainPath(selected), discovery };
    }
    if (discovery && typeof discovery.dataDir === "string" && discovery.dataDir.length > 0) {
      return { accountDir: canonicalDomainPath(discovery.dataDir), discovery };
    }
    const fallback = defaultAccountDirFor(app);
    return { accountDir: fallback !== null ? canonicalDomainPath(fallback) : null, discovery };
  }

  async function deriveProfileIdAsync(app: LinkApp, workspace?: string): Promise<string> {
    if (isLocalConnectorApp(app) && localPortRouteActive(app)) {
      const canonical = typeof workspace === "string" ? existingDirectory(workspace) : null;
      if (canonical === null) {
        throw codedError("UNSUPPORTED", "无法确认本机连接通道的合法源工作区。");
      }
      const entry = readCurrentLocalPortEntry(app, canonical);
      if (entry === null) {
        throw codedError(
          "UNSUPPORTED",
          `${ACP_DISPLAY_NAMES[app]} 本机连接通道尚未完成探测或当前不可用，请先点击探测后再绑定。`,
        );
      }
      return entry.profileId;
    }
    if (isLocalConnectorApp(app)) {
      const evaluation = localConnectors.evaluate(app);
      if (evaluation.state !== "ready" || evaluation.connector === undefined) {
        throw codedError("UNSUPPORTED", evaluation.reason);
      }
      return localConnectors.profileIdFor(evaluation.connector);
    }
    if (isAcpApp(app)) {
      const domain = await resolveAcpDomain(app, loadSelections());
      if (domain.accountDir === null) {
        throw codedError("UNSUPPORTED", "无法确认该应用的配置目录。");
      }
      return acpProfileIdFor(app, domain.accountDir);
    }
    return deriveProfileIdFor(app);
  }

  /* --------------------------------- host drivers ------------------------------------ */

  const driverPool = new Map<string, LinkDriver>();

  const ctxOn = typeof ctx.on === "function" ? ctx.on.bind(ctx) : null;

  function onHostEvent(event: string, listener: (...args: unknown[]) => unknown): () => void {
    if (!ctxOn) return () => {};
    try {
      const off = ctxOn(event, listener);
      return typeof off === "function" ? (off as () => void) : () => {};
    } catch {
      return () => {};
    }
  }

  function canAccessSession(nativeId: string): boolean {
    if (typeof options.remoteAccessAllows === "function") {
      try {
        return options.remoteAccessAllows(nativeId) === true;
      } catch {
        return false;
      }
    }
    try {
      const viaGet = typeof ctx.get === "function" ? ctx.get("remoteAccess") : undefined;
      let direct: unknown;
      try {
        direct = (ctx as unknown as Record<string, unknown>).remoteAccess;
      } catch {
        direct = undefined;
      }
      const remoteAccess = viaGet ?? direct;
      if (isRecord(remoteAccess) && typeof remoteAccess.allows === "function") {
        const allows = remoteAccess.allows as (query: { kind: "session"; id: string }) => unknown;
        return allows({ kind: "session", id: nativeId }) === true;
      }
    } catch {
      return false;
    }
    return true;
  }

  function buildDshDriver(scope: LinkScope, candidateSelection?: LinkAppSelection): LinkDriver {
    const factory = options.drivers?.createDshDriver ?? createDshLinkDriver;
    const driverOptions: DshLinkDriverOptions = {
      scope,
      getSessionController: () =>
        (options.getSessionController() ?? null) as unknown as DshLinkSessionControllerLike | null,
      getWorkspaceRegistry: () =>
        (options.getWorkspaceRegistry?.() ?? null) as unknown as DshLinkWorkspaceRegistryLike | null,
      canAccessSession: (nativeId) => canAccessSession(nativeId),
      wasDeleted: (nativeId) => isDshTombstoned(nativeId),
      subscribeSessionDeleted: (handler) =>
        onHostEvent("workspace/session-deleted", (event: unknown) => {
          const ids = isRecord(event) && Array.isArray(event.sessionIds)
            ? event.sessionIds.filter((id): id is string => typeof id === "string" && id.length > 0)
            : [];
          handler(ids);
        }),
      subscribePreStep: (handler: DshLinkPreStepHandler) =>
        onHostEvent("agent/pre-step", handler as unknown as (...args: unknown[]) => unknown),
      // Cross-session exclusivity is enforced by the core target unique index (TARGET_CLAIMED).
      // Looking at the claim table here would flag the caller's own binding as busy.
      isTargetOccupied: () => false,
    };
    if (candidateSelection !== undefined) {
      // A host-injected factory is the only seam that can bind candidate paths; the default
      // in-process DSH driver always talks to the running host and ignores them.
      return factory({ ...driverOptions, selection: { ...candidateSelection } } as DshLinkDriverOptions);
    }
    return factory(driverOptions);
  }

  function createDshDriverForScope(scope: LinkScope): LinkCreatedDriver | null {
    try {
      const savedSelection = loadSelections().dsh;
      if (
        savedSelection !== undefined
        && (savedSelection.installDir !== undefined || savedSelection.dataDir !== undefined)
      ) {
        const proven = proveDshCandidate(savedSelection, undefined);
        if (!proven.ok) return null;
      }
      const driver = buildDshDriver(scope, savedSelection);
      driverPool.set(scopeKey(scope), driver);
      return { driver, expectedFingerprint: dshDomainFingerprint() };
    } catch {
      return null;
    }
  }

  async function closeDriverQuietly(driver: LinkDriver | null | undefined): Promise<void> {
    if (!driver || typeof driver.close !== "function") return;
    try {
      await driver.close();
    } catch {
      /* best-effort teardown */
    }
  }

  /**
   * Lazily open a host-injected local port for one exact scope. No probe happens here: a
   * missing/expired current() snapshot simply refuses. The opened driver must declare the
   * exact same scope and capability snapshot as the current evidence, and the evidence must
   * still be current after open() resolves; anything else is closed and rejected.
   */
  async function createLocalPortDriverForScope(
    scope: LinkScope,
    hints: LinkDriverHints = {},
  ): Promise<LinkCreatedDriver | null> {
    if (!isLocalConnectorApp(scope.app) || scope.deviceId !== "local") return null;
    const app = scope.app;
    const port = injectedLocalPorts.get(app);
    if (!port || !localPortRouteActive(app)) return null;
    const workspace = existingDirectory(scope.workspace);
    if (workspace === null || workspace !== scope.workspace) return null;
    const entry = readCurrentLocalPortEntry(app, workspace);
    if (entry === null || entry.profileId !== scope.profileId) return null;
    const expected = hints.expectedFingerprint ?? entry.fingerprint;
    if (!isTrustedLinkFingerprint(expected) || entry.fingerprint !== expected) return null;
    let driver: LinkDriver | null = null;
    try {
      const raw = await port.open(
        { app, deviceId: "local", profileId: scope.profileId, workspace },
        expected,
      );
      if (raw === null || raw === undefined || !isRecord(raw)) return null;
      if (
        typeof raw.list !== "function"
        || typeof raw.inspect !== "function"
        || typeof raw.create !== "function"
        || typeof raw.send !== "function"
      ) return null;
      driver = raw as unknown as LinkDriver;
      const rawScope = raw.scope;
      const driverScope: LinkScope | null = isRecord(rawScope)
        && typeof rawScope.app === "string"
        && typeof rawScope.deviceId === "string"
        && typeof rawScope.profileId === "string"
        && typeof rawScope.workspace === "string"
        ? {
            app: rawScope.app as LinkApp,
            deviceId: rawScope.deviceId,
            profileId: rawScope.profileId,
            workspace: rawScope.workspace,
          }
        : null;
      if (
        driverScope === null
        || !sameScope(driverScope, scope)
        || driverScope.workspace !== workspace
      ) {
        await closeDriverQuietly(driver);
        return null;
      }
      const capabilities = snapshotCapabilities(raw.capabilities);
      if (capabilities === null || !sameLocalCapabilities(capabilities, entry.capabilities)) {
        await closeDriverQuietly(driver);
        return null;
      }
      const after = readCurrentLocalPortEntry(app, workspace);
      if (
        after === null
        || after.profileId !== scope.profileId
        || after.fingerprint !== expected
      ) {
        await closeDriverQuietly(driver);
        return null;
      }
      return { driver, expectedFingerprint: expected };
    } catch {
      await closeDriverQuietly(driver);
      return null;
    }
  }

  async function createCodexDriverForScope(
    scope: LinkScope,
    hints: LinkDriverHints,
  ): Promise<LinkCreatedDriver | null> {
    const workspace = existingDirectory(scope.workspace);
    if (!workspace) return null;
    const expectedRaw = hints.expectedFingerprint ?? readStoredFingerprint(scope) ?? undefined;
    if (expectedRaw !== undefined && !isTrustedLinkFingerprint(expectedRaw)) return null;
    const expected = expectedRaw;
    const factory = options.drivers?.createCodexDriver ?? createCodexLinkDriver;
    const savedSelection = loadSelections().codex;
    let driver: CodexLinkDriver | null = null;
    try {
      driver = factory({
        scope,
        ...(expected !== undefined ? { expectedFingerprint: expected } : {}),
        ...(savedSelection !== undefined ? { selection: { ...savedSelection } } : {}),
      } as CodexLinkDriverOptions);
      await driver.ready();
      const fingerprint = driver.identity?.fingerprint;
      if (!isTrustedLinkFingerprint(fingerprint)) {
        await closeDriverQuietly(driver);
        return null;
      }
      if (expected !== undefined && fingerprint !== expected) {
        // The trusted factory independently re-verifies, but never accept a changed identity.
        // Let the catch close this exact instance once on the way out.
        throw coldMismatchError("Codex 程序/配置域摘要与已核验基线不符，已拒绝。");
      }
      if (savedSelection !== undefined) {
        const proof: { app: LinkApp; installDir?: string; executable?: string; dataDir?: string } = { app: "codex" };
        if (savedSelection.installDir !== undefined) {
          const expectedExe = existingExecutableFile(join(savedSelection.installDir, OFFICIAL_EXECUTABLES.codex));
          const actualExe = existingExecutableFile(driver.executable);
          const realDir = existingDirectory(savedSelection.installDir);
          if (
            expectedExe === null
            || actualExe === null
            || realDir === null
            || pathKey(expectedExe) !== pathKey(actualExe)
            || pathKey(dirname(actualExe)) !== pathKey(realDir)
            || !executableNameAllowed("codex", actualExe)
          ) {
            await closeDriverQuietly(driver);
            return null;
          }
          proof.installDir = realDir;
          proof.executable = actualExe;
        }
        if (savedSelection.dataDir !== undefined) {
          const realSelected = existingDirectory(savedSelection.dataDir);
          const hostHome = existingDirectory(resolveCodexHome());
          if (
            realSelected === null
            || hostHome === null
            || pathKey(realSelected) !== pathKey(hostHome)
            || typeof driver.codexHome !== "string"
            || driver.codexHome.length === 0
            || pathKey(driver.codexHome) !== pathKey(realSelected)
          ) {
            await closeDriverQuietly(driver);
            return null;
          }
          proof.dataDir = hostHome;
        }
        storeLocationProof("codex", savedSelection, proof);
      }
      storeFingerprint(scope, fingerprint);
      driverPool.set(scopeKey(scope), driver);
      return { driver, expectedFingerprint: fingerprint };
    } catch (error) {
      await closeDriverQuietly(driver);
      if (isColdMismatchError(error)) throw error;
      // A structured mismatch from the trusted Codex adapter is confirmed evidence; never
      // classify it from message text or fold it into ordinary unavailability.
      if (isRecord(error) && typeof error.code === "string" && error.code.trim().toLowerCase() === "mismatch") {
        throw coldMismatchError("Codex 程序/配置域摘要与已核验基线不符，已拒绝。");
      }
      return null;
    }
  }

  async function createDriver(scope: LinkScope, hints: LinkDriverHints): Promise<LinkCreatedDriver | null> {
    if (!isRecord(scope)) return null;
    if (scope.deviceId !== "local") {
      if (!remoteBridgePort.supportsDevice(scope.deviceId)) return null;
      return await createRemoteDriver(scope, hints ?? {});
    }
    if (scope.app === "dsh") return createDshDriverForScope(scope);
    if (scope.app === "codex") return await createCodexDriverForScope(scope, hints ?? {});
    if (isAcpApp(scope.app)) {
      if (isLocalConnectorApp(scope.app) && localPortRouteActive(scope.app)) {
        return await createLocalPortDriverForScope(scope, hints ?? {});
      }
      return await createAcpDriverForScope(scope, hints ?? {});
    }
    return null;
  }

  function readFingerprint(scope: LinkScope): string | null {
    if (!isRecord(scope) || scope.deviceId !== "local") return null;
    if (scope.app === "dsh") return dshDomainFingerprint();
    if (scope.app === "codex") {
      const driver = driverPool.get(scopeKey(scope));
      if (!driver) return null;
      const identity = (driver as Partial<CodexLinkDriver>).identity;
      const fingerprint = identity?.fingerprint;
      return isTrustedLinkFingerprint(fingerprint) ? fingerprint : null;
    }
    if (isLocalConnectorApp(scope.app) && localPortRouteActive(scope.app)) {
      const app = scope.app;
      const workspace = existingDirectory(scope.workspace);
      if (workspace === null || pathKey(workspace) !== pathKey(scope.workspace)) return null;
      const current = readLocalPortCurrent(app, workspace);
      if (current.kind === "entry") {
        return current.entry.profileId === scope.profileId ? current.entry.fingerprint : null;
      }
      // A thrown/malformed current() is unknown state, never a clean "waiting gone": stop.
      if (current.kind !== "absent") return null;
      // Waiting may legitimately end after a successful send. Only in that fallback do we use
      // read-only paired identity to re-check an existing binding's fingerprint; this never
      // makes probe/open/unbound listing/verified scope valid and open() still requires current.
      const identity = readLocalPortIdentity(app, workspace);
      if (identity === null || identity.profileId !== scope.profileId) return null;
      return identity.fingerprint;
    }
    if (isLocalConnectorApp(scope.app)) {
      const app = scope.app;
      const key = scopeKey(scope);
      const proof = connectorStoredProof(app, scope);
      if (proof === null) {
        // Cancelled/replaced configuration or a changed file digest must not reuse an old proof.
        deleteStoredFingerprint(scope);
        return null;
      }
      const driver = driverPool.get(key);
      const cached = acpDriverFingerprints.get(key);
      if (driver !== undefined && cached !== undefined && cached !== proof.record.fingerprint) return null;
      return isTrustedLinkFingerprint(proof.record.fingerprint) ? proof.record.fingerprint : null;
    }
    if (isAcpApp(scope.app)) {
      const key = scopeKey(scope);
      const driver = driverPool.get(key);
      if (!driver) return null;
      const fingerprint = acpDriverFingerprints.get(key) ?? readStoredFingerprint(scope);
      return isTrustedLinkFingerprint(fingerprint) ? fingerprint : null;
    }
    return null;
  }

  /* --------------------------------- cross-device bridge runtime ---------------------- */

  interface RemoteVerifiedEntry {
    readonly scope: LinkScope;
    readonly capabilities: LinkCapabilities;
    readonly fingerprint: string;
    readonly verifiedAt: number;
    /** Digest-bound tunnel auth context that produced this DSH verification. */
    readonly tunnelSignature?: string;
  }

  const remoteVerifiedScopes = new Map<string, RemoteVerifiedEntry>();
  interface RemoteTunnelEntry {
    readonly signature: string;
    readonly tunnel: SshLocalTunnel;
    readonly epoch: number;
  }
  interface PendingRemoteTunnel {
    readonly signature: string;
    readonly epoch: number;
    promise: Promise<SshLocalTunnel>;
  }
  interface RemoteTunnelSettings {
    readonly remotePort: number;
    readonly token: string;
    readonly webLaunchToken: string;
    readonly profileId?: string;
  }
  type RemoteTunnelSettingsRead =
    | { readonly ok: true; readonly settings: RemoteTunnelSettings }
    | { readonly ok: false; readonly reason: string };

  const remoteTunnels = new Map<string, RemoteTunnelEntry>();
  const pendingRemoteTunnels = new Map<string, PendingRemoteTunnel>();
  const remoteTunnelEpochs = new Map<string, number>();
  const remoteTunnelAuthBlocked = new Map<string, string>();
  const remoteTunnelSignatures = new WeakMap<object, string>();
  const remoteTunnelSecretHistory = new Map<string, Set<string>>();
  const closingTunnels = new WeakMap<object, Promise<void>>();
  const remoteSessions = new Map<string, { readonly signature: string; readonly session: RemoteBridgeSession }>();

  function remoteDeviceConfigFor(deviceId: string): RemoteBridgeDeviceConfig | null {
    if (typeof deviceId !== "string" || deviceId === "local") return null;
    return configuredRemoteBridges.get(deviceId) ?? null;
  }

  function remoteWorkspaceKey(deviceId: string, app: LinkApp, workspace: string): string {
    // Drive-rooted remote paths are case-insensitive; normalize separators/case for cache keys
    // so a canonicalized bind workspace matches the verified scope.
    const trimmed = workspace.replace(/[\\/]+$/, "");
    const normalized = /^[A-Za-z]:/.test(trimmed) ? trimmed.toLowerCase().replace(/\//g, "\\") : trimmed;
    return JSON.stringify([deviceId, app, normalized]);
  }

  function rememberRemoteVerified(entry: RemoteVerifiedEntry): void {
    remoteVerifiedScopes.set(remoteWorkspaceKey(entry.scope.deviceId, entry.scope.app, entry.scope.workspace), entry);
  }

  function remoteVerifiedFor(deviceId: string, app: LinkApp, workspace: string): RemoteVerifiedEntry | null {
    const key = remoteWorkspaceKey(deviceId, app, workspace);
    const entry = remoteVerifiedScopes.get(key);
    if (!entry) return null;
    if (currentTimeMs() - entry.verifiedAt > VERIFICATION_TTL_MS) {
      remoteVerifiedScopes.delete(key);
      return null;
    }
    return entry;
  }

  function forgetRemoteVerified(deviceId: string, app?: LinkApp, scope?: LinkScope): void {
    for (const [key, entry] of [...remoteVerifiedScopes.entries()]) {
      if (entry.scope.deviceId !== deviceId) continue;
      if (app !== undefined && entry.scope.app !== app) continue;
      if (scope !== undefined && remoteWorkspaceKey(entry.scope.deviceId, entry.scope.app, entry.scope.workspace)
        !== remoteWorkspaceKey(scope.deviceId, scope.app, scope.workspace)) continue;
      remoteVerifiedScopes.delete(key);
    }
  }

  function currentRemoteTunnelEpoch(deviceId: string): number {
    return remoteTunnelEpochs.get(deviceId) ?? 0;
  }

  function nextRemoteTunnelEpoch(deviceId: string): number {
    const next = currentRemoteTunnelEpoch(deviceId) + 1;
    remoteTunnelEpochs.set(deviceId, next);
    return next;
  }

  function rememberRemoteTunnelSecrets(deviceId: string, settings: RemoteTunnelSettings): void {
    let history = remoteTunnelSecretHistory.get(deviceId);
    if (!history) {
      history = new Set<string>();
      remoteTunnelSecretHistory.set(deviceId, history);
    }
    if (settings.webLaunchToken.length > 0) history.add(settings.webLaunchToken);
    if (settings.token.length > 0) history.add(settings.token);
  }

  function redactRemoteTunnelText(deviceId: string, raw: string): string {
    let text = raw;
    const secrets = new Set<string>(remoteTunnelSecretHistory.get(deviceId) ?? []);
    const currentConfig = remoteDeviceConfigFor(deviceId)?.dshTunnel;
    if (typeof currentConfig?.webLaunchToken === "string" && currentConfig.webLaunchToken.length > 0) {
      secrets.add(currentConfig.webLaunchToken);
    }
    if (typeof currentConfig?.token === "string" && currentConfig.token.length > 0) {
      secrets.add(currentConfig.token);
    }
    for (const secret of secrets) {
      if (secret.length >= 4) text = text.split(secret).join("[redacted]");
    }
    text = text.replace(/([?&]token=)[^&#\s]+/gi, "$1[redacted]");
    text = text.replace(/dsh-auth-[A-Za-z0-9_-]+=[^\s;,]+/g, "dsh-auth-[redacted]");
    return text;
  }

  function sanitizeRemoteTunnelError(deviceId: string, error: unknown): unknown {
    if (error instanceof Error) {
      const safeMessage = redactRemoteTunnelText(deviceId, error.message);
      if (safeMessage === error.message) return error;
      const safe = new Error(safeMessage) as Error & Record<string, unknown>;
      safe.name = error.name;
      const original = error as unknown as Record<string, unknown>;
      for (const key of ["code", "status", "sent", "reason"] as const) {
        if (original[key] !== undefined) safe[key] = original[key];
      }
      return safe;
    }
    if (isRecord(error)) {
      let changed = false;
      const copy: Record<string, unknown> = { ...error };
      for (const key of ["message", "reason", "error", "detail"] as const) {
        const value = copy[key];
        if (typeof value === "string") {
          const safeValue = redactRemoteTunnelText(deviceId, value);
          if (safeValue !== value) {
            copy[key] = safeValue;
            changed = true;
          }
        }
      }
      return changed ? copy : error;
    }
    return error;
  }

  function readRemoteTunnelSettings(config: RemoteBridgeDeviceConfig): RemoteTunnelSettingsRead {
    const tunnel = config.dshTunnel;
    if (
      !tunnel
      || typeof tunnel.remotePort !== "number"
      || !Number.isInteger(tunnel.remotePort)
      || tunnel.remotePort < 1
      || tunnel.remotePort > 65535
      || typeof tunnel.token !== "string"
      || tunnel.token.length === 0
    ) {
      return { ok: false, reason: "该远端设备未配置隔离宿主隧道参数。" };
    }
    if (typeof tunnel.webLaunchToken !== "string" || tunnel.webLaunchToken.trim().length === 0) {
      return { ok: false, reason: "远端隔离宿主隧道缺少官方登录令牌配置（dshTunnel.webLaunchToken）。" };
    }
    if (!/^[A-Za-z0-9_-]{1,4096}$/.test(tunnel.webLaunchToken)) {
      return { ok: false, reason: "远端隔离宿主隧道官方登录令牌配置无效（dshTunnel.webLaunchToken）。" };
    }
    return {
      ok: true,
      settings: {
        remotePort: tunnel.remotePort,
        token: tunnel.token,
        webLaunchToken: tunnel.webLaunchToken,
        ...(typeof tunnel.profileId === "string" && tunnel.profileId.length > 0 ? { profileId: tunnel.profileId } : {}),
      },
    };
  }

  function remoteTunnelSignature(request: RemoteTunnelRequest): string {
    return JSON.stringify([
      request.target,
      request.remotePort,
      sha256Hex(request.token),
      sha256Hex(request.webLaunchToken ?? ""),
    ]);
  }

  function remoteTunnelRequestFor(
    deviceId: string,
    config: RemoteBridgeDeviceConfig,
    settings: RemoteTunnelSettings,
  ): RemoteTunnelRequest {
    rememberRemoteTunnelSecrets(deviceId, settings);
    return {
      target: remoteSshTargetOf(config),
      remotePort: settings.remotePort,
      token: settings.token,
      webLaunchToken: settings.webLaunchToken,
    };
  }

  function closeRemoteTunnelOnce(tunnel: SshLocalTunnel): Promise<void> {
    const key = tunnel as unknown as object;
    let closing = closingTunnels.get(key);
    if (!closing) {
      closing = Promise.resolve()
        .then(() => tunnel.close())
        .then(() => undefined, () => undefined);
      closingTunnels.set(key, closing);
    }
    return closing;
  }

  async function closeRemoteTunnelBounded(tunnel: SshLocalTunnel): Promise<void> {
    const closing = closeRemoteTunnelOnce(tunnel);
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        closing,
        new Promise<void>((resolveTimeout) => {
          timer = setTimeout(resolveTimeout, REMOTE_TUNNEL_CLOSE_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function startRemoteTunnelCreation(
    deviceId: string,
    request: RemoteTunnelRequest,
    signature: string,
  ): Promise<SshLocalTunnel> {
    const epoch = nextRemoteTunnelEpoch(deviceId);
    const pending: PendingRemoteTunnel = {
      signature,
      epoch,
      promise: Promise.resolve() as unknown as Promise<SshLocalTunnel>,
    };
    pendingRemoteTunnels.set(deviceId, pending);
    const factory = options.remoteTunnelFactory ?? defaultRemoteTunnelFactory;
    const promise = (async () => {
      let tunnel: SshLocalTunnel;
      try {
        tunnel = await Promise.resolve().then(() => factory(request));
      } catch (error) {
        if (pendingRemoteTunnels.get(deviceId) === pending) {
          pendingRemoteTunnels.delete(deviceId);
          if (isRemoteTunnelAuthError(error)) {
            remoteTunnelAuthBlocked.set(deviceId, signature);
            forgetRemoteVerified(deviceId, "dsh");
            nextRemoteTunnelEpoch(deviceId);
          }
        }
        throw sanitizeRemoteTunnelError(deviceId, error);
      }
      if (pendingRemoteTunnels.get(deviceId) !== pending || currentRemoteTunnelEpoch(deviceId) !== epoch) {
        await closeRemoteTunnelBounded(tunnel);
        throw codedError("UNAVAILABLE", "远端隧道配置已变更，需要重新探测。");
      }
      pendingRemoteTunnels.delete(deviceId);
      remoteTunnels.set(deviceId, { signature, tunnel, epoch });
      remoteTunnelSignatures.set(tunnel as unknown as object, signature);
      remoteTunnelAuthBlocked.delete(deviceId);
      return tunnel;
    })();
    pending.promise = promise;
    return promise;
  }

  async function ensureRemoteTunnel(
    deviceId: string,
    request: RemoteTunnelRequest,
    explicitProbe = false,
  ): Promise<SshLocalTunnel> {
    if (typeof request.webLaunchToken !== "string" || request.webLaunchToken.trim().length === 0) {
      throw codedError("UNAVAILABLE", "远端隔离宿主隧道缺少官方登录令牌配置（dshTunnel.webLaunchToken）。");
    }
    const signature = remoteTunnelSignature(request);
    const authBlocked = remoteTunnelAuthBlocked.get(deviceId) === signature;
    if (authBlocked && !explicitProbe) {
      throw codedError("UNAVAILABLE", "远端 DSH 官方登录已失效，需要重新探测。");
    }
    const epoch = currentRemoteTunnelEpoch(deviceId);
    const existing = remoteTunnels.get(deviceId);
    if (!authBlocked && existing && existing.epoch === epoch && existing.signature === signature) {
      return existing.tunnel;
    }
    const pending = pendingRemoteTunnels.get(deviceId);
    if (
      !authBlocked
      && !existing
      && pending
      && pending.epoch === epoch
      && pending.signature === signature
    ) {
      return pending.promise;
    }
    if (existing) {
      remoteTunnels.delete(deviceId);
      nextRemoteTunnelEpoch(deviceId);
      forgetRemoteVerified(deviceId, "dsh");
      await closeRemoteTunnelBounded(existing.tunnel);
    }
    if (pending) {
      pendingRemoteTunnels.delete(deviceId);
      nextRemoteTunnelEpoch(deviceId);
      forgetRemoteVerified(deviceId, "dsh");
    }
    if (explicitProbe) {
      remoteTunnelAuthBlocked.delete(deviceId);
    }
    return await startRemoteTunnelCreation(deviceId, request, signature);
  }

  async function invalidateRemoteTunnelForAuth(deviceId: string, tunnel: SshLocalTunnel): Promise<void> {
    const current = remoteTunnels.get(deviceId);
    if (current && current.tunnel !== tunnel) {
      await closeRemoteTunnelBounded(tunnel);
      return;
    }
    if (current) {
      remoteTunnels.delete(deviceId);
      remoteTunnelAuthBlocked.set(deviceId, current.signature);
      forgetRemoteVerified(deviceId, "dsh");
      nextRemoteTunnelEpoch(deviceId);
      await closeRemoteTunnelBounded(current.tunnel);
      return;
    }
    const signature = remoteTunnelSignatures.get(tunnel as unknown as object);
    if (signature !== undefined) remoteTunnelAuthBlocked.set(deviceId, signature);
    forgetRemoteVerified(deviceId, "dsh");
    const pending = pendingRemoteTunnels.get(deviceId);
    if (!pending || (signature !== undefined && pending.signature === signature)) {
      nextRemoteTunnelEpoch(deviceId);
    }
    await closeRemoteTunnelBounded(tunnel);
  }

  /** A broken/removed trusted tunnel config must never reuse the previous auth object. */
  async function invalidateRemoteTunnelForConfigBreak(deviceId: string): Promise<void> {
    const existing = remoteTunnels.get(deviceId);
    if (existing) {
      remoteTunnels.delete(deviceId);
      nextRemoteTunnelEpoch(deviceId);
      forgetRemoteVerified(deviceId, "dsh");
      await closeRemoteTunnelBounded(existing.tunnel);
    }
    const pending = pendingRemoteTunnels.get(deviceId);
    if (pending) {
      pendingRemoteTunnels.delete(deviceId);
      nextRemoteTunnelEpoch(deviceId);
      forgetRemoteVerified(deviceId, "dsh");
    }
    remoteTunnelAuthBlocked.delete(deviceId);
  }

  async function callTunnelRpc(
    deviceId: string,
    tunnel: SshLocalTunnel,
    body: Record<string, unknown>,
  ): Promise<unknown> {
    try {
      const raw = await tunnel.callJson<unknown>("/superfish/api/agent-links/bridge-rpc", body, { timeoutMs: 60_000 });
      if (isRecord(raw) && raw.ok === true) return raw.data;
      const error = isRecord(raw) && isRecord(raw.error) ? raw.error : null;
      const code = error && typeof error.code === "string" && error.code.length > 0 ? error.code : "BRIDGE_RPC_FAILED";
      const message = error && typeof error.message === "string" && error.message.length > 0 ? error.message : "远端宿主桥接调用失败。";
      throw codedError(code, message);
    } catch (error) {
      if (isRemoteTunnelAuthError(error)) {
        await invalidateRemoteTunnelForAuth(deviceId, tunnel);
      }
      throw sanitizeRemoteTunnelError(deviceId, error);
    }
  }

  async function ensureRemoteBridgeSession(deviceId: string, config: RemoteBridgeDeviceConfig): Promise<RemoteBridgeSession> {
    const signature = JSON.stringify([
      config.ssh,
      config.nodeExe,
      config.dshSource ?? null,
      config.codexHome ?? null,
      config.codexExecutable ?? null,
      config.launchMap ?? null,
    ]);
    const existing = remoteSessions.get(deviceId);
    if (existing && existing.signature === signature) return existing.session;
    if (existing) {
      remoteSessions.delete(deviceId);
      try {
        await existing.session.close();
      } catch {
        /* best-effort replacement */
      }
    }
    const request: RemoteBridgeStartRequest = {
      target: remoteSshTargetOf(config),
      remoteNodeExe: config.nodeExe,
      extraLocalFiles: remoteDriverUploadFiles().map((file) => ({
        localPath: file.localPath,
        remoteRelativePath: file.remoteRelativePath,
        ...(file.sourceText !== undefined ? { sourceText: file.sourceText } : {}),
      })),
      extraConfig: {
        ...(config.dshSource ? { dshSource: config.dshSource } : {}),
        ...(config.codexHome ? { codexHome: config.codexHome } : {}),
        ...(config.codexExecutable ? { codexExecutable: config.codexExecutable } : {}),
        ...(config.launchMap ? { launchMap: config.launchMap } : {}),
      },
      factorySource: buildRemoteDriverFactoryMjs(),
    };
    const factory = options.remoteBridgeSessionFactory ?? defaultRemoteBridgeSessionFactory;
    const session = await factory(request);
    try {
      await session.ready;
    } catch (error) {
      try {
        await session.close();
      } catch {
        /* ignore */
      }
      throw error;
    }
    remoteSessions.set(deviceId, { signature, session });
    return session;
  }

  function dropRemoteBridgeSession(deviceId: string, session: RemoteBridgeSession): void {
    const existing = remoteSessions.get(deviceId);
    if (existing && existing.session === session) remoteSessions.delete(deviceId);
  }

  function remoteCatalogEntriesFor(): readonly LinkDiscovery[] {
    return ALL_LINK_APPS.map((app) => ({
      app,
      installed: null,
      executable: null,
      dataDir: null,
      detail: app === "chatgpt"
        ? "远端普通 ChatGPT 桌面版无公开第三方控制接口，请使用包内 Codex 或官方连接器进行核验。"
        : "远端设备已配置桥接通道，点击探测后按真实核验结果展示；未核验能力不假报可用。",
    }));
  }

  async function verifyRemoteDsh(
    deviceId: string,
    config: RemoteBridgeDeviceConfig,
    workspaceRaw: string,
  ): Promise<unknown> {
    const settingsRead = readRemoteTunnelSettings(config);
    if (!settingsRead.ok) {
      await invalidateRemoteTunnelForConfigBreak(deviceId);
      return { ok: false, reason: settingsRead.reason };
    }
    const tunnelSettings = settingsRead.settings;
    const tunnelRequest = remoteTunnelRequestFor(deviceId, config, tunnelSettings);
    const tunnelSignature = remoteTunnelSignature(tunnelRequest);
    const tunnel = await ensureRemoteTunnel(deviceId, tunnelRequest, true);
    const derived = await callTunnelRpc(deviceId, tunnel, { op: "deriveProfile", workspace: workspaceRaw });
    const profileId = isRecord(derived) && typeof derived.profileId === "string" && derived.profileId.length > 0
      ? derived.profileId
      : "";
    if (profileId.length === 0) return { ok: false, reason: "远端宿主未返回配置域标识。" };
    if (
      typeof tunnelSettings.profileId === "string"
      && tunnelSettings.profileId.length > 0
      && tunnelSettings.profileId !== profileId
    ) {
      return { ok: false, reason: "远端宿主配置域标识与本机配置不一致。" };
    }
    const verifiedRaw = await callTunnelRpc(deviceId, tunnel, {
      op: "verify",
      scope: { app: "dsh", deviceId: "local", profileId, workspace: workspaceRaw },
      workspace: workspaceRaw,
    });
    if (!isRecord(verifiedRaw) || verifiedRaw.ok !== true) {
      const reason = isRecord(verifiedRaw) && typeof verifiedRaw.reason === "string" && verifiedRaw.reason.length > 0
        ? verifiedRaw.reason
        : "远端宿主核验未通过。";
      return { ok: false, reason: redactRemoteTunnelText(deviceId, reason) };
    }
    const scopeRaw = verifiedRaw.scope;
    if (
      !isRecord(scopeRaw)
      || scopeRaw.app !== "dsh"
      || scopeRaw.deviceId !== "local"
      || scopeRaw.profileId !== profileId
      || typeof scopeRaw.workspace !== "string"
      || scopeRaw.workspace.length === 0
      || !isAbsolute(scopeRaw.workspace)
    ) {
      return { ok: false, reason: "远端宿主返回的核验范围无效。" };
    }
    const capabilities = snapshotCapabilities(verifiedRaw.capabilities);
    if (!capabilities) return { ok: false, reason: "远端宿主未返回可信能力描述。" };
    const fingerprint = verifiedRaw.fingerprint;
    if (!isTrustedLinkFingerprint(fingerprint)) return { ok: false, reason: "远端宿主未返回程序/配置域摘要。" };
    const scope: LinkScope = { app: "dsh", deviceId, profileId, workspace: scopeRaw.workspace };
    rememberRemoteVerified({ scope, capabilities, fingerprint, verifiedAt: currentTimeMs(), tunnelSignature });
    return {
      ok: true,
      scope,
      capabilities,
      fingerprint,
      detail: typeof verifiedRaw.detail === "string" && verifiedRaw.detail.length > 0
        ? redactRemoteTunnelText(deviceId, verifiedRaw.detail)
        : "远端隔离宿主核验通过。",
    };
  }

  async function verifyRemoteBridgeApp(
    deviceId: string,
    config: RemoteBridgeDeviceConfig,
    app: LinkApp,
    workspaceRaw: string,
  ): Promise<unknown> {
    const session = await ensureRemoteBridgeSession(deviceId, config);
    const bridgeKey = remoteBridgeKeyOf({ deviceId, app });
    const launch = isAcpApp(app) ? config.launchMap?.[app] : undefined;
    let response: unknown;
    try {
      response = await session.call(
        "verify",
        {
          app,
          bridgeKey,
          scope: { app, deviceId, profileId: "pending", workspace: workspaceRaw },
          workspace: workspaceRaw,
          ...(launch !== undefined ? { launch } : {}),
        },
        { timeoutMs: 60_000 },
      );
    } catch (error) {
      if (isBridgeTransportError(error)) dropRemoteBridgeSession(deviceId, session);
      throw error;
    }
    if (!isRecord(response) || response.ok !== true) {
      const reason = isRecord(response) && typeof response.reason === "string" && response.reason.length > 0
        ? response.reason
        : "远端应用核验未通过。";
      return { ok: false, reason: redactRemoteTunnelText(deviceId, reason) };
    }
    const scopeRaw = response.scope;
    if (
      !isRecord(scopeRaw)
      || scopeRaw.app !== app
      || scopeRaw.deviceId !== deviceId
      || typeof scopeRaw.profileId !== "string"
      || scopeRaw.profileId.length === 0
      || typeof scopeRaw.workspace !== "string"
      || scopeRaw.workspace.length === 0
      || !isAbsolute(scopeRaw.workspace)
    ) {
      return { ok: false, reason: "远端应用返回的核验范围无效。" };
    }
    const capabilities = snapshotCapabilities(response.capabilities);
    if (!capabilities) return { ok: false, reason: "远端应用未返回可信能力描述。" };
    const fingerprint = response.fingerprint;
    if (!isTrustedLinkFingerprint(fingerprint)) return { ok: false, reason: "远端应用未返回程序/配置域摘要。" };
    const scope: LinkScope = {
      app,
      deviceId,
      profileId: scopeRaw.profileId,
      workspace: scopeRaw.workspace,
    };
    rememberRemoteVerified({ scope, capabilities, fingerprint, verifiedAt: currentTimeMs() });
    return {
      ok: true,
      scope,
      capabilities,
      fingerprint,
      ...(typeof response.detail === "string" && response.detail.length > 0
        ? { detail: redactRemoteTunnelText(deviceId, response.detail) }
        : {}),
    };
  }

  async function verifyRemoteApp(deviceId: string, app: LinkApp, sessionUid?: string): Promise<unknown> {
    void sessionUid;
    const config = remoteDeviceConfigFor(deviceId);
    if (!config) {
      forgetRemoteVerified(deviceId, app);
      return { ok: false, reason: "未配置该远端设备的桥接通道。" };
    }
    if (app === "chatgpt") {
      forgetRemoteVerified(deviceId, app);
      return { ok: false, reason: "ChatGPT 普通桌面版无公开第三方控制接口，请使用包内 Codex 或官方连接器。" };
    }
    const workspaceRaw = typeof config.defaultWorkspace === "string" ? config.defaultWorkspace : "";
    if (workspaceRaw.length === 0) {
      forgetRemoteVerified(deviceId, app);
      return { ok: false, reason: "未配置该远端设备的默认工作区，无法核验。" };
    }
    try {
      let result: unknown;
      if (app === "dsh") result = await verifyRemoteDsh(deviceId, config, workspaceRaw);
      else if (app === "codex" || isAcpApp(app)) result = await verifyRemoteBridgeApp(deviceId, config, app, workspaceRaw);
      else result = { ok: false, reason: "该应用未接入远端桥接核验。" };
      if (!isRecord(result) || result.ok !== true) forgetRemoteVerified(deviceId, app);
      return result;
    } catch (error) {
      forgetRemoteVerified(deviceId, app);
      return { ok: false, reason: redactRemoteTunnelText(deviceId, errorTextOf(error) || "远端核验失败。") };
    }
  }

  async function canonicalRemoteWorkspace(deviceId: string, workspace: string, app?: LinkApp): Promise<string> {
    const config = remoteDeviceConfigFor(deviceId);
    if (!config) throw codedError("UNAVAILABLE", "未配置该远端设备的桥接通道。");
    if (typeof workspace !== "string" || workspace.trim().length === 0) {
      throw codedError("INVALID_INPUT", "工作区目录不能为空。");
    }
    const preferTunnel = app === undefined || app === "dsh";
    if (preferTunnel && config.dshTunnel !== undefined) {
      const settingsRead = readRemoteTunnelSettings(config);
      if (!settingsRead.ok) {
        await invalidateRemoteTunnelForConfigBreak(deviceId);
        throw codedError("UNAVAILABLE", settingsRead.reason);
      }
      const tunnel = await ensureRemoteTunnel(
        deviceId,
        remoteTunnelRequestFor(deviceId, config, settingsRead.settings),
        false,
      );
      const result = await callTunnelRpc(deviceId, tunnel, { op: "checkWorkspace", workspace });
      if (isRecord(result) && result.ok === true && typeof result.workspace === "string" && result.workspace.length > 0) {
        return result.workspace;
      }
      const reasonRaw = isRecord(result) && typeof result.reason === "string" && result.reason.length > 0
        ? result.reason
        : "";
      throw codedError("INVALID_INPUT", redactRemoteTunnelText(deviceId, reasonRaw) || "远端工作区目录不可用。");
    }
    const session = await ensureRemoteBridgeSession(deviceId, config);
    let result: unknown;
    try {
      result = await session.call("checkWorkspace", { workspace });
    } catch (error) {
      if (isBridgeTransportError(error)) dropRemoteBridgeSession(deviceId, session);
      throw error;
    }
    if (isRecord(result) && result.ok === true && typeof result.workspace === "string" && result.workspace.length > 0) {
      return result.workspace;
    }
    const reason = isRecord(result) && typeof result.reason === "string" && result.reason.length > 0 ? result.reason : "";
    throw codedError("INVALID_INPUT", reason || "远端工作区目录不可用。");
  }

  async function readRemoteFingerprint(scope: LinkScope): Promise<string | null> {
    if (!isRecord(scope) || scope.deviceId === "local") return null;
    const config = remoteDeviceConfigFor(scope.deviceId);
    if (!config) return null;
    if (scope.app === "dsh") {
      const settingsRead = readRemoteTunnelSettings(config);
      if (!settingsRead.ok) {
        await invalidateRemoteTunnelForConfigBreak(scope.deviceId);
        return null;
      }
      try {
        const request = remoteTunnelRequestFor(scope.deviceId, config, settingsRead.settings);
        const signature = remoteTunnelSignature(request);
        const verifiedEntry = remoteVerifiedFor(scope.deviceId, "dsh", scope.workspace);
        if (!verifiedEntry || verifiedEntry.tunnelSignature !== signature) {
          try {
            await ensureRemoteTunnel(scope.deviceId, request, false);
          } catch {
            /* auth/config invalidation leaves the scope unverifiable */
          }
          return null;
        }
        const tunnel = await ensureRemoteTunnel(scope.deviceId, request, false);
        const result = await callTunnelRpc(scope.deviceId, tunnel, {
          op: "fingerprint",
          scope: { ...scope, deviceId: "local" },
        });
        return isRecord(result) && isTrustedLinkFingerprint(result.fingerprint)
          ? result.fingerprint
          : null;
      } catch {
        return null;
      }
    }
    if (scope.app === "codex" || isAcpApp(scope.app)) {
      let session: RemoteBridgeSession | null = null;
      try {
        session = await ensureRemoteBridgeSession(scope.deviceId, config);
        const result = await session.call(
          "driver.fingerprint",
          { scope, bridgeKey: remoteBridgeKeyOf({ deviceId: scope.deviceId, app: scope.app }) },
          { timeoutMs: 15_000 },
        );
        return isRecord(result) && isTrustedLinkFingerprint(result.fingerprint)
          ? result.fingerprint
          : null;
      } catch (error) {
        if (session !== null && isBridgeTransportError(error)) dropRemoteBridgeSession(scope.deviceId, session);
        return null;
      }
    }
    return null;
  }

  async function createRemoteDriver(scope: LinkScope, hints: LinkDriverHints): Promise<LinkCreatedDriver | null> {
    const config = remoteDeviceConfigFor(scope.deviceId);
    if (!config) return null;
    const verified = remoteVerifiedFor(scope.deviceId, scope.app, scope.workspace);
    if (
      !verified
      || verified.scope.profileId !== scope.profileId
      || verified.scope.app !== scope.app
      || verified.scope.deviceId !== scope.deviceId
    ) {
      return null;
    }
    if (hints.expectedFingerprint !== undefined && hints.expectedFingerprint !== verified.fingerprint) return null;
    if (scope.app === "dsh") {
      const settingsRead = readRemoteTunnelSettings(config);
      if (!settingsRead.ok) {
        await invalidateRemoteTunnelForConfigBreak(scope.deviceId);
        return null;
      }
      try {
        const request = remoteTunnelRequestFor(scope.deviceId, config, settingsRead.settings);
        const signature = remoteTunnelSignature(request);
        const tunnel = await ensureRemoteTunnel(scope.deviceId, request, false);
        const stillVerified = remoteVerifiedFor(scope.deviceId, scope.app, scope.workspace);
        if (
          !stillVerified
          || stillVerified.fingerprint !== verified.fingerprint
          || stillVerified.scope.profileId !== scope.profileId
          || stillVerified.tunnelSignature !== signature
        ) {
          return null;
        }
        const callRpc = (op: string, payload: Record<string, unknown>): Promise<unknown> =>
          callTunnelRpc(scope.deviceId, tunnel, { ...payload, op });
        const driver = createRemoteTunnelDshDriver({
          scope,
          capabilities: verified.capabilities,
          fingerprint: verified.fingerprint,
          callRpc,
        });
        return { driver, expectedFingerprint: verified.fingerprint };
      } catch {
        return null;
      }
    }
    if (scope.app === "codex" || isAcpApp(scope.app)) {
      try {
        const session = await ensureRemoteBridgeSession(scope.deviceId, config);
        const driver = createRemoteSshLinkDriver({
          scope,
          capabilities: verified.capabilities,
          session,
          bridgeKey: remoteBridgeKeyOf({ deviceId: scope.deviceId, app: scope.app }),
          closeSessionOnClose: false,
        });
        return { driver, expectedFingerprint: verified.fingerprint };
      } catch {
        return null;
      }
    }
    return null;
  }

  const remoteBridgePort: AgentLinkRemoteBridgePort = {
    supportsDevice: (deviceId) =>
      typeof deviceId === "string" && deviceId !== "local" && configuredRemoteBridges.has(deviceId),
    catalogEntries: async (deviceId, sessionUid) => {
      void deviceId;
      void sessionUid;
      return remoteCatalogEntriesFor();
    },
    verifyApp: (deviceId, app, sessionUid) => verifyRemoteApp(deviceId, app, sessionUid),
    canonicalWorkspace: (deviceId, workspace, app) => canonicalRemoteWorkspace(deviceId, workspace, app),
    deriveProfileId: async (app, scopeInfo) => {
      const entry = remoteVerifiedFor(scopeInfo.deviceId, app, scopeInfo.workspace);
      if (!entry) throw codedError("UNAVAILABLE", "远端应用尚未核验，无法派生配置域标识。");
      const current = await readRemoteFingerprint(entry.scope);
      if (current === null || current !== entry.fingerprint) {
        forgetRemoteVerified(scopeInfo.deviceId, app, entry.scope);
        throw codedError("UNAVAILABLE", "程序/配置域信息已变化或暂时无法复核，请重新探测。");
      }
      return entry.scope.profileId;
    },
    readFingerprint: (scope) => readRemoteFingerprint(scope),
    invalidateVerification: (deviceId, app, scope) => {
      forgetRemoteVerified(deviceId, app, scope);
    },
  };

  /* --------------------------------- isolated-host bridge RPC ------------------------- */

  function bridgeInnerScope(raw: unknown): LinkScope {
    if (
      !isRecord(raw)
      || raw.app !== "dsh"
      || raw.deviceId !== "local"
      || typeof raw.profileId !== "string"
      || raw.profileId.length === 0
      || typeof raw.workspace !== "string"
      || raw.workspace.length === 0
      || !isAbsolute(raw.workspace)
    ) {
      throw codedError("INVALID_INPUT", "桥接范围无效。");
    }
    return { app: "dsh", deviceId: "local", profileId: raw.profileId, workspace: raw.workspace };
  }

  function bridgeDshFingerprint(workspace: string): string {
    return `dsht_${sha256Hex(`dsh-tunnel\0${dshDomainFingerprint()}\0${bridgeProfileId}\0${pathKey(workspace)}`).slice(0, 40)}`;
  }

  function bridgeDriverFor(body: Record<string, unknown>): { readonly driver: LinkDriver; readonly scope: LinkScope } {
    const scope = bridgeInnerScope(body.scope);
    if (scope.profileId !== bridgeProfileId) throw codedError("INVALID_INPUT", "桥接配置域标识不一致。");
    const canonical = existingDirectory(scope.workspace);
    if (!canonical || pathKey(canonical) !== pathKey(scope.workspace)) {
      throw codedError("INVALID_INPUT", "桥接工作区目录不可用。");
    }
    const driver = bridgeDshDrivers.get(scopeKey(scope));
    if (!driver) throw codedError("DRIVER_UNAVAILABLE", "远端宿主桥接驱动尚未核验。");
    return { driver, scope };
  }

  function dropBridgeDshDriver(scope: LinkScope): void {
    const key = scopeKey(scope);
    const driver = bridgeDshDrivers.get(key);
    if (!driver) return;
    bridgeDshDrivers.delete(key);
    void closeDriverQuietly(driver);
  }

  function readOnlyControllerSignal(): AbortSignal | undefined {
    return typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(10_000)
      : undefined;
  }

  async function bridgeVerify(body: Record<string, unknown>): Promise<unknown> {
    const rawScope = body.scope;
    if (!isRecord(rawScope) || rawScope.app !== "dsh") return { ok: false, reason: "桥接核验仅支持本机 DSH 应用。" };
    if (rawScope.deviceId !== "local") return { ok: false, reason: "桥接核验范围必须是本机身份。" };
    if (
      typeof rawScope.profileId === "string"
      && rawScope.profileId.length > 0
      && rawScope.profileId !== bridgeProfileId
    ) {
      return { ok: false, reason: "桥接配置域标识不一致。" };
    }
    const workspaceRaw = typeof body.workspace === "string" && body.workspace.length > 0
      ? body.workspace
      : typeof rawScope.workspace === "string"
        ? rawScope.workspace
        : "";
    const workspace = existingDirectory(workspaceRaw);
    if (!workspace) return { ok: false, reason: "远端工作区目录不存在或不是目录。" };
    const scope: LinkScope = { app: "dsh", deviceId: "local", profileId: bridgeProfileId, workspace };
    let controller: Record<string, unknown>;
    try {
      const rawController = options.getSessionController();
      if (!isRecord(rawController)) {
        dropBridgeDshDriver(scope);
        return { ok: false, reason: "远端 DSH 会话控制器不可用。" };
      }
      controller = rawController;
    } catch (error) {
      dropBridgeDshDriver(scope);
      return { ok: false, reason: errorTextOf(error) || "远端 DSH 会话控制器不可用。" };
    }
    if (
      typeof controller.list !== "function"
      || typeof controller.create !== "function"
      || typeof controller.rename !== "function"
      || typeof controller.prompt !== "function"
    ) {
      dropBridgeDshDriver(scope);
      return { ok: false, reason: "远端 DSH 会话控制器缺少必要的会话能力。" };
    }
    let listedController: unknown;
    try {
      const listFn = controller.list as (request: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>;
      listedController = await listFn.call(controller, {}, readOnlyControllerSignal());
    } catch (error) {
      dropBridgeDshDriver(scope);
      return { ok: false, reason: `远端 DSH 会话列表读取失败：${errorTextOf(error) || "无法访问控制器"}` };
    }
    if (!Array.isArray(listedController) && !(isRecord(listedController) && Array.isArray(listedController.items))) {
      dropBridgeDshDriver(scope);
      return { ok: false, reason: "远端 DSH 会话控制器返回了无法识别的会话列表。" };
    }
    try {
      let driver = bridgeDshDrivers.get(scopeKey(scope));
      if (!driver) {
        driver = buildDshDriver(scope);
        if (
          !driver
          || typeof driver.list !== "function"
          || typeof driver.inspect !== "function"
          || typeof driver.create !== "function"
          || typeof driver.send !== "function"
        ) {
          dropBridgeDshDriver(scope);
          return { ok: false, reason: "远端 DSH 驱动缺少必要的会话能力。" };
        }
        bridgeDshDrivers.set(scopeKey(scope), driver);
      }
      let listedDriver: unknown;
      try {
        listedDriver = await driver.list("");
      } catch (error) {
        dropBridgeDshDriver(scope);
        return { ok: false, reason: `远端 DSH 驱动只读会话核验失败：${errorTextOf(error) || "无法读取会话"}` };
      }
      if (!isRecord(listedDriver) || !Array.isArray(listedDriver.targets)) {
        dropBridgeDshDriver(scope);
        return { ok: false, reason: "远端 DSH 驱动返回了无法识别的会话列表。" };
      }
      const capabilities = snapshotCapabilities((driver as unknown as { capabilities?: unknown }).capabilities);
      if (!capabilities) {
        dropBridgeDshDriver(scope);
        return { ok: false, reason: "远端 DSH 驱动未声明可信能力描述。" };
      }
      // Capability flags must match the controller methods actually observed; never trust a
      // static driver declaration when the controller lacks the corresponding surface.
      capabilities.create = capabilities.create === true
        && typeof controller.create === "function"
        && typeof controller.rename === "function";
      capabilities.resume = capabilities.resume === true && typeof controller.prompt === "function";
      capabilities.observe = capabilities.observe === true && typeof controller.events === "function";
      const fingerprint = bridgeDshFingerprint(workspace);
      return { ok: true, scope, capabilities, fingerprint, detail: "远端 DSH 会话控制器已核验。" };
    } catch (error) {
      dropBridgeDshDriver(scope);
      return { ok: false, reason: errorTextOf(error) || "远端 DSH 驱动创建失败。" };
    }
  }

  async function bridgeRpcPort(input: { readonly body: unknown; readonly headers: Record<string, string> }): Promise<unknown> {
    if (bridgeToken === null) throw codedError("UNAVAILABLE", "桥接端点未启用。");
    const authorization = headerValueOf(input.headers, "authorization");
    if (!constantTimeTokenMatches(authorization, `Bearer ${bridgeToken}`)) {
      throw codedError("UNAUTHORIZED", "桥接鉴权未通过。");
    }
    if (!isRecord(input.body)) throw codedError("INVALID_INPUT", "桥接请求体格式无效。");
    const body = input.body;
    const op = typeof body.op === "string" ? body.op : "";
    switch (op) {
      case "checkWorkspace": {
        const real = existingDirectory(body.workspace);
        return real ? { ok: true, workspace: real } : { ok: false, reason: "远端工作区目录不存在或不是目录" };
      }
      case "deriveProfile":
        return { profileId: bridgeProfileId };
      case "verify":
        return await bridgeVerify(body);
      case "list": {
        const { driver } = bridgeDriverFor(body);
        const query = typeof body.query === "string" ? body.query : "";
        return await driver.list(query);
      }
      case "inspect": {
        const { driver } = bridgeDriverFor(body);
        if (typeof body.nativeId !== "string" || body.nativeId.length === 0) {
          throw codedError("INVALID_INPUT", "目标标识不能为空。");
        }
        return await driver.inspect(body.nativeId);
      }
      case "create": {
        const { driver } = bridgeDriverFor(body);
        const createInputRaw = body.input;
        if (
          !isRecord(createInputRaw)
          || typeof createInputRaw.title !== "string"
          || typeof createInputRaw.requestId !== "string"
          || createInputRaw.requestId.length === 0
        ) {
          throw codedError("INVALID_INPUT", "创建输入无效。");
        }
        if (createInputRaw.model !== undefined && typeof createInputRaw.model !== "string") {
          throw codedError("INVALID_INPUT", "模型参数无效。");
        }
        const createInput: { title: string; requestId: string; model?: string } = {
          title: createInputRaw.title,
          requestId: createInputRaw.requestId,
        };
        if (typeof createInputRaw.model === "string") createInput.model = createInputRaw.model;
        return await driver.create(createInput);
      }
      case "send": {
        const { driver, scope } = bridgeDriverFor(body);
        const sendInput = body.input;
        if (!isRecord(sendInput) || !isRecord(sendInput.target)) {
          throw codedError("INVALID_INPUT", "发送输入无效。");
        }
        const target = sendInput.target;
        if (
          target.app !== "dsh"
          || target.deviceId !== "local"
          || target.profileId !== scope.profileId
          || target.workspace !== scope.workspace
          || typeof target.nativeId !== "string"
          || target.nativeId.length === 0
          || typeof target.title !== "string"
        ) {
          throw codedError("INVALID_INPUT", "目标范围不匹配。");
        }
        if (
          typeof sendInput.requestId !== "string"
          || sendInput.requestId.length === 0
          || typeof sendInput.text !== "string"
          || !Array.isArray(sendInput.history)
          || !Array.isArray(sendInput.notes)
        ) {
          throw codedError("INVALID_INPUT", "发送输入无效。");
        }
        if (sendInput.model !== undefined && typeof sendInput.model !== "string") {
          throw codedError("INVALID_INPUT", "模型参数无效。");
        }
        const mappedTarget: LinkTarget = {
          app: "dsh",
          deviceId: "local",
          profileId: target.profileId,
          workspace: target.workspace,
          nativeId: target.nativeId,
          title: target.title,
        };
        const mappedInput: {
          target: LinkTarget;
          requestId: string;
          text: string;
          history: LinkTurn[];
          notes: string[];
          model?: string;
        } = {
          target: mappedTarget,
          requestId: sendInput.requestId,
          text: sendInput.text,
          history: sendInput.history as LinkTurn[],
          notes: sendInput.notes as string[],
        };
        if (typeof sendInput.model === "string") mappedInput.model = sendInput.model;
        return await driver.send(mappedInput);
      }
      case "observe": {
        const { driver } = bridgeDriverFor(body);
        if (typeof driver.observe !== "function") throw codedError("UNSUPPORTED", "远端 DSH 驱动不支持观察。");
        if (typeof body.nativeId !== "string" || body.nativeId.length === 0) {
          throw codedError("INVALID_INPUT", "目标标识不能为空。");
        }
        return await driver.observe(body.nativeId);
      }
      case "fingerprint": {
        const scope = bridgeInnerScope(body.scope);
        if (scope.profileId !== bridgeProfileId) return { fingerprint: null };
        const workspace = existingDirectory(scope.workspace);
        if (!workspace) return { fingerprint: null };
        return { fingerprint: bridgeDshFingerprint(workspace) };
      }
      default:
        throw codedError("INVALID_INPUT", "不支持的桥接操作。");
    }
  }

  /* --------------------------------- discovery & verification ------------------------ */

  const pendingLocationCandidates = new Map<LinkApp, PendingLocationCandidate>();

  interface DshControllerCheckResult {
    readonly ok: boolean;
    readonly reason?: string;
    readonly controller?: Record<string, unknown>;
  }

  async function checkDshControllerReadOnly(): Promise<DshControllerCheckResult> {
    let raw: unknown;
    try {
      raw = options.getSessionController();
    } catch (error) {
      return { ok: false, reason: errorTextOf(error) || "会话控制器不可用" };
    }
    if (!isRecord(raw)) return { ok: false, reason: "会话控制器不可用" };
    let listFn: unknown;
    let createFn: unknown;
    let renameFn: unknown;
    let promptFn: unknown;
    try {
      listFn = raw.list;
      createFn = raw.create;
      renameFn = raw.rename;
      promptFn = raw.prompt;
    } catch {
      return { ok: false, reason: "会话控制器不可用" };
    }
    if (
      typeof listFn !== "function"
      || typeof createFn !== "function"
      || typeof renameFn !== "function"
      || typeof promptFn !== "function"
    ) {
      return { ok: false, reason: "会话控制器缺少必要的会话能力" };
    }
    let listed: unknown;
    try {
      listed = await (listFn as (request: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>)
        .call(raw, {}, readOnlyControllerSignal());
    } catch (error) {
      return { ok: false, reason: `会话列表读取失败：${errorTextOf(error) || "无法访问控制器"}` };
    }
    if (!Array.isArray(listed) && !(isRecord(listed) && Array.isArray(listed.items))) {
      return { ok: false, reason: "会话控制器返回了无法识别的会话列表" };
    }
    return { ok: true, controller: raw };
  }

  async function verifyDshDriverReadOnly(
    driver: LinkDriver,
    controller: Record<string, unknown>,
  ): Promise<LinkCapabilities> {
    if (
      !driver
      || typeof driver.list !== "function"
      || typeof driver.inspect !== "function"
      || typeof driver.create !== "function"
      || typeof driver.send !== "function"
    ) {
      throw new Error("DSH 驱动缺少必要的会话能力。");
    }
    let listed: unknown;
    try {
      listed = await driver.list("");
    } catch (error) {
      throw new Error(`DSH 驱动只读会话核验失败：${errorTextOf(error) || "无法读取会话"}。`);
    }
    if (!isRecord(listed) || !Array.isArray(listed.targets)) {
      throw new Error("DSH 驱动返回了无法识别的会话列表。");
    }
    const capabilities = snapshotCapabilities((driver as unknown as { capabilities?: unknown }).capabilities);
    if (!capabilities) throw new Error("DSH 驱动未声明可信能力描述。");
    capabilities.create = capabilities.create === true
      && typeof controller.create === "function"
      && typeof controller.rename === "function";
    capabilities.resume = capabilities.resume === true && typeof controller.prompt === "function";
    capabilities.observe = capabilities.observe === true && typeof controller.events === "function";
    return capabilities;
  }

  function proveDshCandidate(
    selection: LinkAppSelection,
    pending: PendingLocationCandidate | undefined,
  ): { ok: true; proof: VerifiedLocationProof } | { ok: false; reason: string } {
    const proof: { app: LinkApp; installDir?: string; executable?: string; dataDir?: string } = { app: "dsh" };
    const hostExe = currentDesktopHostExecutable();
    if (selection.dataDir !== undefined) {
      const hostHomeRaw = resolveDshHomeDir();
      const hostHome = existingDirectory(hostHomeRaw);
      const candidateData = existingDirectory(selection.dataDir);
      if (
        hostHome === null
        || candidateData === null
        || pathKey(hostHome) !== pathKey(candidateData)
      ) {
        return {
          ok: false,
          reason: "DSH 候选数据目录与当前运行宿主实际数据目录不一致，无法由当前运行宿主证明。",
        };
      }
      proof.dataDir = hostHome;
    }
    if (selection.installDir !== undefined) {
      let candidateExe: string | null;
      if (pending !== undefined) {
        candidateExe = pending.executable !== undefined ? existingExecutableFile(pending.executable) : null;
      } else {
        candidateExe = existingExecutableFile(join(selection.installDir, OFFICIAL_EXECUTABLES.dsh));
      }
      if (candidateExe === null) {
        return {
          ok: false,
          reason: "DSH 候选程序不是可信的非空可执行文件，无法由当前运行宿主证明。",
        };
      }
      if (hostExe === null) {
        return {
          ok: false,
          reason: "当前为命令行宿主或宿主可执行文件不可用，无法由当前运行宿主证明桌面程序候选。",
        };
      }
      if (
        pathKey(candidateExe) !== pathKey(hostExe)
        || pathKey(dirname(candidateExe)) !== pathKey(dirname(hostExe))
        || pathKey(selection.installDir) !== pathKey(dirname(hostExe))
      ) {
        return {
          ok: false,
          reason: "DSH 候选程序与当前运行宿主实际可执行文件不一致，无法由当前运行宿主证明。",
        };
      }
      proof.installDir = dirname(hostExe);
      proof.executable = hostExe;
    }
    if (
      selection.installDir === undefined
      && selection.dataDir !== undefined
      && proof.executable === undefined
      && hostExe !== null
    ) {
      proof.executable = hostExe;
    }
    return { ok: true, proof };
  }

  function proveStoredExecutable(
    app: LinkApp,
    selection: LinkAppSelection,
    proof: VerifiedLocationProof | undefined,
  ): string | null {
    if (proof === undefined || typeof proof.executable !== "string") return null;
    const realExe = existingExecutableFile(proof.executable);
    if (realExe === null) return null;
    if (!executableNameAllowed(app, realExe)) return null;
    if (selection.installDir !== undefined) {
      const realDir = existingDirectory(selection.installDir);
      if (realDir === null || proof.installDir === undefined) return null;
      if (pathKey(proof.installDir) !== pathKey(realDir)) return null;
      if (pathKey(dirname(realExe)) !== pathKey(realDir)) return null;
      if (app === "dsh") {
        const hostExe = currentDesktopHostExecutable();
        if (hostExe === null || pathKey(hostExe) !== pathKey(realExe)) return null;
      } else if (isAcpApp(app) && typeof options.drivers?.acpLaunchResolver !== "function") {
        if (app === "antigravity") {
          const trusted = trustedAntigravityCliExecutable();
          if (trusted === null || pathKey(trusted) !== pathKey(realExe)) return null;
        } else {
          return null;
        }
      }
      return realExe;
    }
    if (app === "dsh") {
      const hostExe = currentDesktopHostExecutable();
      return hostExe !== null && pathKey(hostExe) === pathKey(realExe) ? hostExe : null;
    }
    if (isAcpApp(app)) return null;
    return realExe;
  }

  function proveStoredDataDir(
    app: LinkApp,
    selection: LinkAppSelection,
    proof: VerifiedLocationProof | undefined,
  ): string | null {
    if (selection.dataDir === undefined) return null;
    if (proof === undefined || typeof proof.dataDir !== "string") return null;
    const realData = existingDirectory(selection.dataDir);
    if (realData === null || pathKey(proof.dataDir) !== pathKey(realData)) return null;
    if (app === "dsh") {
      const hostHome = existingDirectory(resolveDshHomeDir());
      return hostHome !== null && pathKey(hostHome) === pathKey(realData) ? hostHome : null;
    }
    if (app === "codex") {
      const hostHome = existingDirectory(resolveCodexHome());
      return hostHome !== null && pathKey(hostHome) === pathKey(realData) ? hostHome : null;
    }
    return null;
  }

  const baseDiscover =
    options.drivers?.discoverMetadata ?? ((selections: AgentLinkSelections) => discoverAgentLinks({ selections }));

  async function discoverWithLocationProof(selections: AgentLinkSelections): Promise<readonly LinkDiscovery[]> {
    const rawList = await baseDiscover(selections);
    if (!Array.isArray(rawList)) return rawList as unknown as readonly LinkDiscovery[];
    const proofs = readLocationProofs();
    const mapped = rawList.map((rawItem) => {
      if (!isRecord(rawItem) || typeof rawItem.app !== "string") return rawItem as unknown as LinkDiscovery;
      const app = rawItem.app as LinkApp;
      if (!ALL_LINK_APPS.includes(app)) return rawItem as unknown as LinkDiscovery;
      const selection = selections?.[app];
      if (!selection || (selection.installDir === undefined && selection.dataDir === undefined)) {
        return rawItem as unknown as LinkDiscovery;
      }
      const proof = proofs[app];
      const next: LinkDiscovery = { ...(rawItem as unknown as LinkDiscovery) };
      const selectedInstall = selection.installDir !== undefined;
      const selectedData = selection.dataDir !== undefined;
      const provenExe = proveStoredExecutable(app, selection, proof);
      if (selectedInstall) {
        next.executable = provenExe;
        next.installed = provenExe !== null;
      } else if (provenExe !== null) {
        next.executable = provenExe;
      }
      if (selectedData) {
        const provenData = proveStoredDataDir(app, selection, proof);
        next.dataDir = provenData;
        if (!selectedInstall) {
          next.installed = provenData !== null ? true : next.installed;
        }
      }
      return next;
    });
    // Explicitly registered local connectors own the actual launch entry and configuration
    // domain for WorkBuddy/ZCode: catalog metadata must reflect that service and never echo
    // desktop directories/executables or unverified frontend candidates as the backend.
    return mapped.map((item) => {
      if (!isRecord(item) || !isLocalConnectorApp(item.app)) return item as unknown as LinkDiscovery;
      const app = item.app;
      const evaluation = localConnectors.evaluate(app);
      if (evaluation.state === "ready" && evaluation.connector !== undefined) {
        const connector = evaluation.connector;
        return {
          app,
          installed: true,
          executable: connector.executable,
          dataDir: connector.configDir,
          detail: m(
            "已登记独立后台连接器。",
            `预期协议服务：${connector.serverName}；固定启动方式：${connector.args.join(" ") || "无参数"}。`,
            `独立配置路径已登记，并通过固定环境变量 ${localConnectorConfigEnvKey(connector.app)} 传给连接器。`,
            "连接器实际读取该配置路径尚未经真实程序实测。",
            "不代表已确认运行时隔离。",
            "尚未核验前不声称可用。",
          ),
        } satisfies LinkDiscovery;
      }
      if (evaluation.state === "restricted") {
        return {
          app,
          installed: null,
          executable: null,
          dataDir: null,
          detail: `独立连接器登记受限：${evaluation.reason}`,
        } satisfies LinkDiscovery;
      }
      // An injected local port owns the channel only after the legacy registry is truly
      // unconfigured and no saved/candidate location selection exists. Catalog reads stay
      // metadata-only and never call probe/current/open; no desktop paths are echoed.
      if (localPortRouteActive(app, selections)) {
        return {
          app,
          installed: null,
          executable: null,
          dataDir: null,
          detail: m(
            `${ACP_DISPLAY_NAMES[app]} 本机连接通道已接入。`,
            "目录读取不会启动应用、探测或发信；仅在用户点击探测后握手核验，未核验前不声称可用。",
          ),
        } satisfies LinkDiscovery;
      }
      return item as unknown as LinkDiscovery;
    });
  }

  const discover = (selections: AgentLinkSelections): Promise<readonly LinkDiscovery[]> =>
    discoverWithLocationProof(selections);

  /* --------------------------------- ACP drivers -------------------------------------- */

  const injectedAcpPool = options.drivers?.acpPool ?? null;
  let ownedAcpPool: PersistentAcpClientPool | null = null;
  const acpDriverFingerprints = new Map<string, string>();

  function getAcpPool(): AcpClientPoolLike {
    if (injectedAcpPool !== null) return injectedAcpPool;
    if (ownedAcpPool === null) ownedAcpPool = new PersistentAcpClientPool();
    return ownedAcpPool;
  }

  function resolveAcpLaunch(app: AcpLinkApp, context: AcpLaunchResolverContext): AcpLaunch | null {
    const resolver = options.drivers?.acpLaunchResolver;
    try {
      return resolver ? resolver(app, context) : defaultAcpLaunchFor(app, context);
    } catch (error) {
      const detail = errorTextOf(error);
      throw new Error(`ACP 启动入口解析失败：${detail || "入口配置无效"}。`, { cause: error });
    }
  }

  async function acquireAcpClient(pool: AcpClientPoolLike, launch: AcpLaunch): Promise<PersistentAcpClient> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        if (typeof launch.key === "string" && launch.key.length > 0) {
          try {
            void Promise.resolve(pool.close(launch.key)).catch(() => {});
          } catch {
            /* best effort: a timed-out handshake must not remain cached */
          }
        }
        reject(new Error("ACP 握手超时：未在限定时间内取得服务端身份。"));
      }, ACP_VERIFY_TIMEOUT_MS);
      timer.unref?.();
    });
    try {
      return await Promise.race([pool.acquire(launch), timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  interface AcpDriverSetup {
    pool: AcpClientPoolLike;
    launch: AcpLaunch;
    scope: LinkScope;
    identity: AcpServerIdentity;
    verifyServer: AcpServerVerifier;
    fingerprint: string;
    /** True only when the launch came from the host's own default antigravity resolver. */
    launchFromTrustedDefault: boolean;
    /** Present only for an explicitly registered local connector (workbuddy/zcode). */
    connectorConfigDigest?: string;
  }

  /**
   * Explicitly registered local connector setup: launch authority comes only from the
   * host-trusted registry (never from HTTP selections), the handshake must report the
   * registered protocol service name, and persisted probe proof is required before any
   * driver for a binding/target may be created.
   */
  async function prepareLocalConnectorDriverSetup(
    app: LocalConnectorApp,
    workspace: string,
    selections: AgentLinkSelections,
    pendingExecutable: string | undefined,
    options: { readonly requireProbeProof: boolean },
  ): Promise<AcpDriverSetup> {
    const displayName = ACP_DISPLAY_NAMES[app];
    const selection = selections[app];
    if (selection?.dataDir !== undefined) {
      throw new Error(`${displayName} 候选数据目录无法由 ACP 启动握手证明，已拒绝保存。`);
    }
    const evaluation = localConnectors.evaluate(app);
    if (evaluation.state !== "ready" || evaluation.connector === undefined) {
      throw new Error(evaluation.reason);
    }
    const connector = evaluation.connector;
    const profileId = localConnectors.profileIdFor(connector);
    const scope: LinkScope = { app, deviceId: "local", profileId, workspace };
    if (options.requireProbeProof) {
      const proof = connectorStoredProof(app, scope);
      if (
        proof === null
        || localConnectors.configDigestOf(proof.connector) !== localConnectors.configDigestOf(connector)
      ) {
        throw new Error(`${displayName} 独立连接器尚未探测核验或配置已变更，请重新探测后再使用。`);
      }
    }
    const rawLaunch = localConnectors.launchFor(connector, workspace);
    const prepared = prepareAcpLaunch(app, workspace, rawLaunch);
    const actualExecutable = existingExecutableFile(prepared.command);
    if (actualExecutable === null || pathKey(actualExecutable) !== pathKey(connector.executable)) {
      throw new Error(`${displayName} 登记的连接器程序无法核实，已拒绝。`);
    }
    const preparedArgs = prepared.args ?? [];
    if (
      preparedArgs.length !== connector.args.length
      || preparedArgs.some((arg, index) => arg !== connector.args[index])
      || prepared.permissionPolicy !== "reject"
      || pathKey(prepared.cwd) !== pathKey(workspace)
    ) {
      throw new Error(`${displayName} 本地连接器的固定调用方式与登记不符，已拒绝。`);
    }
    // The fixed environment mapping is host-owned: prepared.env after prepareAcpLaunch must
    // equal launchFor(connector, workspace).env exactly (same keys, string values, no extra or
    // dropped entries). HTTP selections/requests can never contribute environment variables.
    const expectedLaunchEnv = localConnectors.launchFor(connector, workspace).env;
    if (!exactFixedEnvMatches(prepared.env, expectedLaunchEnv)) {
      throw new Error(`${displayName} 本地连接器的固定环境映射与登记不符，已拒绝。`);
    }
    if (selection?.installDir !== undefined) {
      const realDir = existingDirectory(selection.installDir);
      if (realDir === null) {
        throw new Error(`${displayName} 候选程序目录无效，已拒绝保存。`);
      }
      if (pathKey(dirname(actualExecutable)) !== pathKey(realDir)) {
        throw new Error(`${displayName} 候选程序目录与实际 ACP 启动入口不一致，已拒绝保存。`);
      }
      if (pendingExecutable !== undefined) {
        const pendingReal = existingExecutableFile(pendingExecutable);
        if (pendingReal === null || pathKey(pendingReal) !== pathKey(actualExecutable)) {
          throw new Error(`${displayName} 候选程序与实际 ACP 启动入口不一致，已拒绝保存。`);
        }
      } else if (!executableNameAllowed(app, actualExecutable)) {
        throw new Error(`${displayName} 候选程序与实际 ACP 启动入口不一致，已拒绝保存。`);
      }
    }
    const pool = getAcpPool();
    const launched: AcpLaunch = {
      ...prepared,
      key: prepared.key ?? acpLaunchKeyFor(app, profileId, workspace),
    };
    const client = await acquireAcpClient(pool, launched);
    const infoRaw = client.initialized?.agentInfo;
    const info = isRecord(infoRaw) ? infoRaw : null;
    const agentName = info && typeof info.name === "string" ? info.name : "";
    const agentVersion = info && typeof info.version === "string" ? info.version : "";
    if (agentName.length === 0 || agentVersion.length === 0) {
      throw new Error("ACP 握手返回的身份信息不完整（缺少 agentInfo 的名称或版本）。");
    }
    if (agentName !== connector.serverName) {
      throw new Error(m(
        `${displayName} ACP 握手返回的协议服务名 ${agentName}`,
        ` 与登记的预期服务名 ${connector.serverName} 不符，已拒绝。`,
      ));
    }
    const accountRef = localConnectors.accountRefFor(connector, systemUserName());
    const identity: AcpServerIdentity = {
      app,
      deviceId: "local",
      profileId,
      workspace,
      agentName,
      agentVersion,
      accountRef,
    };
    const verifyServer: AcpServerVerifier = (verified) => {
      const replyRaw = verified.initialized?.agentInfo;
      const reply = isRecord(replyRaw) ? replyRaw : null;
      if (!reply || reply.name !== agentName || reply.version !== agentVersion) return null;
      return { workspace, accountRef, agentName, agentVersion };
    };
    const fingerprint = localConnectors.fingerprintFor(connector, workspace, accountRef, agentName, agentVersion);
    return {
      pool,
      launch: launched,
      scope,
      identity,
      verifyServer,
      fingerprint,
      launchFromTrustedDefault: false,
      connectorConfigDigest: localConnectors.configDigestOf(connector),
    };
  }

  async function prepareAcpDriverSetup(
    app: AcpLinkApp,
    workspace: string,
    selections: AgentLinkSelections,
    pendingExecutable?: string,
    probeOptions: { readonly requireProbeProof?: boolean } = {},
  ): Promise<AcpDriverSetup> {
    if (isLocalConnectorApp(app)) {
      return await prepareLocalConnectorDriverSetup(app, workspace, selections, pendingExecutable, {
        requireProbeProof: probeOptions.requireProbeProof === true,
      });
    }
    const selection = selections[app];
    if (selection?.dataDir !== undefined) {
      throw new Error(`${ACP_DISPLAY_NAMES[app]} 候选数据目录无法由 ACP 启动握手证明，已拒绝保存。`);
    }
    const domain = await resolveAcpDomain(app, selections);
    if (domain.accountDir === null) {
      throw new Error(`未确认 ${ACP_DISPLAY_NAMES[app]} 的配置目录，无法核验 ACP 驱动。`);
    }
    const profileId = acpProfileIdFor(app, domain.accountDir);
    const scope: LinkScope = { app, deviceId: "local", profileId, workspace };
    const rawLaunch = resolveAcpLaunch(app, {
      workspace,
      ...(selections[app] !== undefined ? { selection: selections[app] } : {}),
      discovery: domain.discovery,
    });
    if (rawLaunch === null) throw new Error(missingAcpLaunchMessage(app));
    const prepared = prepareAcpLaunch(app, workspace, rawLaunch);
    const actualExecutable = existingExecutableFile(prepared.command);
    if (actualExecutable === null) {
      throw new Error(`${ACP_DISPLAY_NAMES[app]} 启动入口不是有效的可执行文件，未执行握手。`);
    }
    if (selection?.installDir !== undefined) {
      const realDir = existingDirectory(selection.installDir);
      if (realDir === null) {
        throw new Error(`${ACP_DISPLAY_NAMES[app]} 候选程序目录无效，已拒绝保存。`);
      }
      if (pathKey(dirname(actualExecutable)) !== pathKey(realDir)) {
        throw new Error(`${ACP_DISPLAY_NAMES[app]} 候选程序目录与实际 ACP 启动入口不一致，已拒绝保存。`);
      }
      if (pendingExecutable !== undefined) {
        const pendingReal = existingExecutableFile(pendingExecutable);
        if (pendingReal === null || pathKey(pendingReal) !== pathKey(actualExecutable)) {
          throw new Error(`${ACP_DISPLAY_NAMES[app]} 候选程序与实际 ACP 启动入口不一致，已拒绝保存。`);
        }
      } else if (!executableNameAllowed(app, actualExecutable)) {
        throw new Error(`${ACP_DISPLAY_NAMES[app]} 候选程序与实际 ACP 启动入口不一致，已拒绝保存。`);
      }
    }
    const pool = getAcpPool();
    const launched: AcpLaunch = {
      ...prepared,
      key: prepared.key ?? acpLaunchKeyFor(app, profileId, workspace),
    };
    const client = await acquireAcpClient(pool, launched);
    const infoRaw = client.initialized?.agentInfo;
    const info = isRecord(infoRaw) ? infoRaw : null;
    const agentName = info && typeof info.name === "string" ? info.name : "";
    const agentVersion = info && typeof info.version === "string" ? info.version : "";
    if (agentName.length === 0 || agentVersion.length === 0) {
      throw new Error("ACP 握手返回的身份信息不完整（缺少 agentInfo 的名称或版本）。");
    }
    const accountRef = acpAccountRefFor(app, domain.accountDir);
    const identity: AcpServerIdentity = {
      app,
      deviceId: "local",
      profileId,
      workspace,
      agentName,
      agentVersion,
      accountRef,
    };
    const verifyServer: AcpServerVerifier = (verified) => {
      const replyRaw = verified.initialized?.agentInfo;
      const reply = isRecord(replyRaw) ? replyRaw : null;
      if (!reply || reply.name !== agentName || reply.version !== agentVersion) return null;
      return { workspace, accountRef, agentName, agentVersion };
    };
    const fingerprint = acpFingerprintFor(app, profileId, workspace, accountRef, agentName, agentVersion);
    return {
      pool,
      launch: launched,
      scope,
      identity,
      verifyServer,
      fingerprint,
      launchFromTrustedDefault: app === "antigravity"
        && options.drivers?.acpLaunchResolver === undefined
        && options.drivers?.createAcpDriver === undefined,
    };
  }

  async function createAcpDriverFromSetup(setup: AcpDriverSetup): Promise<LinkDriver> {
    const factory = options.drivers?.createAcpDriver ?? createAcpLinkDriver;
    const driver = await factory({
      pool: setup.pool as unknown as PersistentAcpClientPool,
      launch: setup.launch,
      scope: setup.scope,
      identity: setup.identity,
      verifyServer: setup.verifyServer,
      closePoolEntry: false,
    });
    try {
      await awaitDriverReady(driver);
    } catch (error) {
      await closeDriverQuietly(driver);
      throw error;
    }
    return driver;
  }

  let defaultAgyModelsExecutor: AgyModelsQueryExecutor | null = null;

  /**
   * `agy models` is advisory metadata for local antigravity only. Production uses the host's
   * default verified agy launch; tests inject `agyModelsExecutor` and the module's source
   * validation still rejects any launch command that is not a real local `agy` executable.
   */
  function agyModelsExecutorForSetup(setup: AcpDriverSetup): AgyModelsQueryExecutor | null {
    if (setup.scope.app !== "antigravity" || setup.scope.deviceId !== "local") return null;
    const injected = options.drivers?.agyModelsExecutor;
    if (injected !== undefined) return injected;
    if (!setup.launchFromTrustedDefault) return null;
    if (defaultAgyModelsExecutor === null) defaultAgyModelsExecutor = createAgyModelsExecutor();
    return defaultAgyModelsExecutor;
  }

  async function verifyAcpApp(
    app: AcpLinkApp,
    selections: AgentLinkSelections,
    sessionUid?: string,
    pendingExecutable?: string,
  ): Promise<LinkVerifiedApp | null> {
    let driver: LinkDriver | null = null;
    try {
      const workspace = await pickWorkspaceForVerify(sessionUid);
      if (!workspace) return null;
      const setup = await prepareAcpDriverSetup(app, workspace, selections, pendingExecutable);
      driver = await createAcpDriverFromSetup(setup);
      const capabilities = snapshotCapabilities(driver.capabilities);
      if (!capabilities) throw new Error("ACP 驱动未声明可信的能力描述。");
      if (capabilities.tiers.background !== "available") {
        if (capabilities.tiers.background === "auth") {
          throw new Error("ACP 核验未通过：服务端要求认证（Authentication required，-32000），请先完成官方登录后重试。");
        }
        throw new Error("ACP 核验未通过：服务端未提供可用的 session/list 与 session/load 能力，无法观察后台会话。");
      }
      if (!isTrustedLinkFingerprint(setup.fingerprint)) {
        throw new Error("ACP 核验结果缺少有效的程序/配置域摘要。");
      }
      storeFingerprint(
        setup.scope,
        setup.fingerprint,
        setup.connectorConfigDigest !== undefined && isLocalConnectorApp(app)
          ? {
              connectorApp: app,
              connectorProfileId: setup.scope.profileId,
              connectorConfigDigest: setup.connectorConfigDigest,
            }
          : undefined,
      );
      const selection = selections[app];
      if (selection?.installDir !== undefined) {
        const realDir = existingDirectory(selection.installDir);
        const verifiedExe = existingExecutableFile(setup.launch.command);
        if (realDir === null || verifiedExe === null) {
          throw new Error(`${ACP_DISPLAY_NAMES[app]} 候选程序或目录无法核实，已拒绝保存。`);
        }
        storeLocationProof(app, selection, { app, installDir: realDir, executable: verifiedExe });
      }
      // Advisory model suggestions for the first selection: only after the explicit local
      // antigravity ACP handshake succeeded. Existing driver-provided model evidence wins;
      // a failed/empty/malformed query leaves models absent instead of inventing availability.
      // This probe path is the only place `agy models` is queried; bind/send/observe never run it.
      if (
        app === "antigravity"
        && setup.scope.deviceId === "local"
        && capabilities.models === undefined
      ) {
        const modelExecutor = agyModelsExecutorForSetup(setup);
        if (modelExecutor !== null) {
          try {
            const suggested = await queryAgyModels(modelExecutor, {
              app: "antigravity",
              deviceId: "local",
              executable: setup.launch.command,
            });
            if (suggested.ok) capabilities.models = suggested.models.map((model) => model.id);
          } catch {
            /* advisory only: query failure must never break the handshake or claim availability */
          }
        }
      }
      return { scope: setup.scope, capabilities, fingerprint: setup.fingerprint };
    } finally {
      await closeDriverQuietly(driver);
    }
  }

  async function createAcpDriverForScope(
    scope: LinkScope,
    hints: LinkDriverHints,
  ): Promise<LinkCreatedDriver | null> {
    if (!isAcpApp(scope.app)) return null;
    const app = scope.app;
    const workspace = existingDirectory(scope.workspace);
    if (!workspace) return null;
    let driver: LinkDriver | null = null;
    try {
      const selections = loadSelections();
      if (isLocalConnectorApp(app)) {
        const evaluation = localConnectors.evaluate(app);
        if (
          evaluation.state === "ready"
          && evaluation.connector !== undefined
          && localConnectors.profileIdFor(evaluation.connector) !== scope.profileId
        ) {
          throw coldMismatchError("ACP 配置域与绑定范围不符，已拒绝。");
        }
      }
      const setup = await prepareAcpDriverSetup(app, workspace, selections, undefined, {
        requireProbeProof: true,
      });
      const expected = hints.expectedFingerprint ?? readStoredFingerprint(scope) ?? undefined;
      if (expected !== undefined && !isTrustedLinkFingerprint(expected)) return null;
      if (!isTrustedLinkFingerprint(setup.fingerprint)) return null;
      if (setup.scope.profileId !== scope.profileId) {
        throw coldMismatchError("ACP 配置域与绑定范围不符，已拒绝。");
      }
      if (expected !== undefined && setup.fingerprint !== expected) {
        throw coldMismatchError("ACP 程序/配置域摘要与已核验基线不符，已拒绝。");
      }
      driver = await createAcpDriverFromSetup(setup);
      const driverScopeRaw = (driver as unknown as { scope?: unknown }).scope;
      const driverScope = isRecord(driverScopeRaw)
        ? {
            app: driverScopeRaw.app,
            deviceId: driverScopeRaw.deviceId,
            profileId: driverScopeRaw.profileId,
            workspace: driverScopeRaw.workspace,
          }
        : null;
      if (
        !driverScope ||
        driverScope.app !== app ||
        driverScope.deviceId !== "local" ||
        driverScope.profileId !== scope.profileId ||
        typeof driverScope.workspace !== "string" ||
        pathKey(driverScope.workspace) !== pathKey(workspace)
      ) {
        await closeDriverQuietly(driver);
        return null;
      }
      const capabilities = snapshotCapabilities(driver.capabilities);
      if (!capabilities || capabilities.tiers.background !== "available") {
        await closeDriverQuietly(driver);
        return null;
      }
      const savedSelection = selections[app];
      if (savedSelection?.installDir !== undefined) {
        const realDir = existingDirectory(savedSelection.installDir);
        const verifiedExe = existingExecutableFile(setup.launch.command);
        if (realDir !== null && verifiedExe !== null) {
          storeLocationProof(app, savedSelection, { app, installDir: realDir, executable: verifiedExe });
        }
      }
      storeFingerprint(
        scope,
        setup.fingerprint,
        setup.connectorConfigDigest !== undefined && isLocalConnectorApp(app)
          ? {
              connectorApp: app,
              connectorProfileId: scope.profileId,
              connectorConfigDigest: setup.connectorConfigDigest,
            }
          : undefined,
      );
      const key = scopeKey(scope);
      const originalClose = typeof driver.close === "function" ? driver.close.bind(driver) : null;
      if (originalClose !== null) {
        // Once closed (by runtime eviction or assembly disposal) the cached identity is no
        // longer live evidence: drop only the entries that still point at this instance.
        driver.close = async () => {
          try {
            await originalClose();
          } finally {
            if (driverPool.get(key) === driver) {
              driverPool.delete(key);
              acpDriverFingerprints.delete(key);
            }
          }
        };
      }
      driverPool.set(key, driver);
      acpDriverFingerprints.set(key, setup.fingerprint);
      return { driver, expectedFingerprint: setup.fingerprint };
    } catch (error) {
      await closeDriverQuietly(driver);
      if (isColdMismatchError(error)) throw error;
      return null;
    }
  }

  async function validateSelectionAsync(
    app: LinkApp,
    input: LinkSelectionValidationInput,
  ): Promise<LinkAppSelection | null> {
    pendingLocationCandidates.delete(app);
    if (isLocalConnectorApp(app) && localPortRouteActive(app)) {
      throw new Error(
        `${ACP_DISPLAY_NAMES[app]} 本机连接通道不接受手输程序、数据目录或位置修正，避免与显式探测路径混用。`,
      );
    }
    try {
      if (!isRecord(input)) return null;
      const patch: LinkAppSelection = {};
      let resolvedInstallDir: string | undefined;
      let resolvedExecutable: string | undefined;
      let acceptsAcpCli = false;
      if (input.executable !== undefined) {
        const raw = input.executable;
        if (typeof raw !== "string" || !isAgentLinkLocalPath(raw)) return null;
        if (extname(raw).toLowerCase() !== ".exe") return null;
        const lowerBase = basename(raw).toLowerCase();
        const official = OFFICIAL_EXECUTABLES[app];
        const allowedNames = isAcpApp(app)
          ? [official, ...ACP_CLI_EXECUTABLES[app]].filter(
              (name): name is string => typeof name === "string" && name.length > 0,
            )
          : official
            ? [official]
            : [];
        if (allowedNames.length === 0 || !allowedNames.some((name) => name.toLowerCase() === lowerBase)) return null;
        acceptsAcpCli =
          isAcpApp(app) && ACP_CLI_EXECUTABLES[app].some((name) => name.toLowerCase() === lowerBase);
        let stat;
        try {
          stat = statSync(raw);
        } catch {
          return null;
        }
        if (!stat.isFile()) return null;
        if (isAcpApp(app) && stat.size <= 0) return null;
        try {
          resolvedExecutable = realpathSync.native(raw);
        } catch {
          return null;
        }
        let dir: string;
        try {
          dir = realpathSync.native(dirname(raw));
        } catch {
          return null;
        }
        if (!existingDirectory(dir)) return null;
        resolvedInstallDir = dir;
        patch.installDir = dir;
      }
      let resolvedDataDir: string | undefined;
      if (input.dataDir !== undefined) {
        const raw = input.dataDir;
        if (typeof raw !== "string" || !isAgentLinkLocalPath(raw)) return null;
        const real = existingDirectory(raw);
        if (!real) return null;
        resolvedDataDir = real;
        patch.dataDir = real;
      }
      if (patch.installDir === undefined && patch.dataDir === undefined) return null;
      const selection: { installDir?: string; dataDir?: string } = {};
      if (resolvedInstallDir !== undefined) selection.installDir = resolvedInstallDir;
      if (resolvedDataDir !== undefined) selection.dataDir = resolvedDataDir;
      let discoveries: unknown;
      try {
        discoveries = await baseDiscover({ [app]: selection });
      } catch {
        return null;
      }
      if (!Array.isArray(discoveries)) return null;
      const entry = (discoveries as readonly LinkDiscovery[]).find((item) => item && item.app === app);
      const pending: PendingLocationCandidate = {
        app,
        selectionKey: selectionKeyOf(app, patch),
        ...(resolvedExecutable !== undefined ? { executable: resolvedExecutable } : {}),
        ...(resolvedInstallDir !== undefined ? { installDir: resolvedInstallDir } : {}),
        ...(resolvedDataDir !== undefined ? { dataDir: resolvedDataDir } : {}),
      };
      if (acceptsAcpCli) {
        // The official CLI entry is proven by its whitelisted name, location and the real
        // ACP handshake in verifyApp; discovery only knows desktop executable names.
        pendingLocationCandidates.set(app, pending);
        return patch;
      }
      if (!entry || entry.installed !== true) return null;
      pendingLocationCandidates.set(app, pending);
      return patch;
    } catch {
      return null;
    }
  }

  function candidateVerificationError(message: string, cause?: unknown): Error {
    return Object.assign(
      new Error(message, cause !== undefined ? { cause } : undefined),
      { agentLinkCandidateFailure: true },
    );
  }

  function isCandidateVerificationError(error: unknown): boolean {
    return isRecord(error) && error.agentLinkCandidateFailure === true;
  }

  async function verifyApp(
    app: LinkApp,
    selections: AgentLinkSelections,
    sessionUid?: string,
  ): Promise<LinkVerifiedApp | null> {
    const selection = selections[app];
    const hasCandidate = selection !== undefined
      && (selection.installDir !== undefined || selection.dataDir !== undefined);
    const pendingRaw = pendingLocationCandidates.get(app);
    pendingLocationCandidates.delete(app);
    const pending = pendingRaw !== undefined
      && selectionKeyOf(app, selection) === pendingRaw.selectionKey
      ? pendingRaw
      : undefined;
    if (app === "dsh") {
      const workspace = await pickWorkspaceForVerify(sessionUid);
      if (hasCandidate) {
        if (!workspace) throw candidateVerificationError("无法确定 DSH 候选位置对应的工作区。");
        const controller = await checkDshControllerReadOnly();
        if (!controller.ok || !controller.controller) {
          throw candidateVerificationError(
            `DSH 候选位置的会话控制器只读核验未通过：${controller.reason ?? "会话控制器不可用"}。`,
          );
        }
        const scope: LinkScope = {
          app: "dsh",
          deviceId: "local",
          profileId: dshProfileFingerprint(),
          workspace,
        };
        let driver: LinkDriver | null = null;
        try {
          driver = buildDshDriver(scope, selection);
          let capabilities: LinkCapabilities;
          try {
            capabilities = await verifyDshDriverReadOnly(driver, controller.controller);
          } catch (error) {
            throw candidateVerificationError(
              `DSH 候选位置握手失败：${errorTextOf(error) || "无法读取会话"}。`,
              error,
            );
          }
          const proven = proveDshCandidate(selection!, pending);
          if (!proven.ok) throw candidateVerificationError(proven.reason);
          storeLocationProof("dsh", selection!, proven.proof);
          return { scope, capabilities, fingerprint: dshDomainFingerprint() };
        } catch (error) {
          if (isCandidateVerificationError(error)) throw error;
          throw candidateVerificationError(
            `DSH 候选位置握手失败：${errorTextOf(error) || "无法完成核验"}。`,
            error,
          );
        } finally {
          await closeDriverQuietly(driver);
        }
      }
      if (!workspace) throw new Error("无法确定 DSH 当前工作区，无法核验会话控制器。");
      const controller = await checkDshControllerReadOnly();
      if (!controller.ok || !controller.controller) {
        throw new Error(`DSH 只读核验未通过：${controller.reason ?? "会话控制器不可用"}。`);
      }
      const scope: LinkScope = {
        app: "dsh",
        deviceId: "local",
        profileId: dshProfileFingerprint(),
        workspace,
      };
      let driver: LinkDriver | null = null;
      try {
        driver = buildDshDriver(scope);
        const capabilities = await verifyDshDriverReadOnly(driver, controller.controller);
        return { scope, capabilities, fingerprint: dshDomainFingerprint() };
      } catch (error) {
        throw new Error(`DSH 只读核验未通过：${errorTextOf(error) || "无法完成核验"}。`);
      } finally {
        await closeDriverQuietly(driver);
      }
    }
    if (app === "codex") {
      const customFactory = options.drivers?.createCodexDriver;
      let driver: CodexLinkDriver | null = null;
      try {
        if (hasCandidate && typeof customFactory !== "function") {
          let discovered: ReturnType<typeof discoverCodexInstallation> | null = null;
          try {
            discovered = discoverCodexInstallation();
          } catch {
            discovered = null;
          }
          if (!discovered || discovered.installed !== true || typeof discovered.executable !== "string" || discovered.executable.length === 0) {
            throw candidateVerificationError("Codex 候选位置无法由官方安装握手证明，已拒绝保存。");
          }
          if (
            selection!.installDir !== undefined
            && pathKey(selection!.installDir) !== pathKey(dirname(discovered.executable))
          ) {
            throw candidateVerificationError("Codex 候选程序目录与实际官方安装不一致，已拒绝保存。");
          }
          if (
            selection!.dataDir !== undefined
            && (typeof discovered.dataDir !== "string" || pathKey(selection!.dataDir) !== pathKey(discovered.dataDir))
          ) {
            throw candidateVerificationError("Codex 候选数据目录与当前 CODEX_HOME 不一致，已拒绝保存。");
          }
        }
        const workspace = await pickWorkspaceForVerify(sessionUid);
        if (!workspace) return null;
        const scope: LinkScope = {
          app: "codex",
          deviceId: "local",
          profileId: codexProfileFingerprint(),
          workspace,
        };
        const factory = customFactory ?? createCodexLinkDriver;
        const factoryInput = hasCandidate && selection !== undefined
          ? { scope, selection: { ...selection } }
          : { scope };
        driver = factory(factoryInput as CodexLinkDriverOptions);
        await driver.ready();
        if (hasCandidate && selection !== undefined) {
          const proof: { app: LinkApp; installDir?: string; executable?: string; dataDir?: string } = { app: "codex" };
          if (selection.installDir !== undefined) {
            const expectedExecutable = pending?.executable !== undefined
              ? existingExecutableFile(pending.executable)
              : existingExecutableFile(join(selection.installDir, OFFICIAL_EXECUTABLES.codex));
            const actualExecutable = existingExecutableFile(driver.executable);
            const realDir = existingDirectory(selection.installDir);
            if (
              expectedExecutable === null
              || actualExecutable === null
              || realDir === null
              || pathKey(expectedExecutable) !== pathKey(actualExecutable)
              || pathKey(dirname(actualExecutable)) !== pathKey(realDir)
              || !executableNameAllowed("codex", actualExecutable)
            ) {
              throw candidateVerificationError("Codex 候选程序与实际握手程序不一致，已拒绝保存。");
            }
            proof.installDir = realDir;
            proof.executable = actualExecutable;
          }
          if (selection.dataDir !== undefined) {
            const realSelected = existingDirectory(selection.dataDir);
            const hostHome = existingDirectory(resolveCodexHome());
            const actualHome = driver.codexHome;
            if (
              typeof actualHome !== "string"
              || actualHome.length === 0
              || realSelected === null
              || pathKey(actualHome) !== pathKey(realSelected)
            ) {
              throw candidateVerificationError("Codex 候选数据目录与实际握手目录不一致，已拒绝保存。");
            }
            if (hostHome === null || pathKey(hostHome) !== pathKey(realSelected)) {
              throw candidateVerificationError("Codex 候选数据目录与当前 CODEX_HOME 不一致，已拒绝保存。");
            }
            proof.dataDir = hostHome;
          }
          if (proof.executable === undefined) {
            const actualExecutable = existingExecutableFile(driver.executable);
            if (actualExecutable !== null && executableNameAllowed("codex", actualExecutable)) {
              proof.executable = actualExecutable;
            }
          }
          storeLocationProof("codex", selection, proof);
        }
        const fingerprint = driver.identity?.fingerprint;
        if (!isTrustedLinkFingerprint(fingerprint)) return null;
        const capabilities = driver.capabilities as LinkCapabilities | undefined;
        if (!capabilities) return null;
        storeFingerprint(scope, fingerprint);
        return { scope, capabilities, fingerprint };
      } catch (error) {
        if (isCandidateVerificationError(error)) throw error;
        if (hasCandidate) {
          throw candidateVerificationError(
            `Codex 候选位置握手失败：${errorTextOf(error) || "无法完成核验"}。`,
            error,
          );
        }
        return null;
      } finally {
        await closeDriverQuietly(driver);
      }
    }
    if (
      isLocalConnectorApp(app)
      && localPortRouteActive(app, selections)
      && !hasCandidate
      && pendingRaw === undefined
    ) {
      const port = injectedLocalPorts.get(app);
      if (port !== undefined) {
        const workspace = await pickWorkspaceForVerify(sessionUid);
        if (!workspace) {
          throw new Error(`无法确定 ${ACP_DISPLAY_NAMES[app]} 的有效源工作区，未执行本机连接通道探测。`);
        }
        return await verifyLocalPortApp(app, workspace, port);
      }
    }
    if (isAcpApp(app)) return await verifyAcpApp(app, selections, sessionUid, pending?.executable);
    return null;
  }

  /* --------------------------------- runtime ports ----------------------------------- */

  let relayCleanup: AgentLinkRelayCleanup | null = null;
  let commandHandle: AgentLinkCommandHandle | null = null;

  function otherAppEvidenceFor(app: LinkApp) {
    if (!isAcpApp(app)) return null;
    const baseline = explainOtherAppWithoutService(app);
    if (!isLocalConnectorApp(app)) return baseline;
    if (localPortRouteActive(app)) {
      const detail = m(
        `${ACP_DISPLAY_NAMES[app]} 本机连接通道已接入；`,
        "尚未探测核验，不自动启动或发信，也不标记为可用。",
      );
      return {
        capabilities: {
          tiers: {
            sidebar: "unknown" as const,
            background: "unknown" as const,
            task: "unknown" as const,
            connector: "unknown" as const,
          },
          create: false,
          resume: false,
          context: false,
          observe: false,
        },
        reasons: {
          background: m(
            `${ACP_DISPLAY_NAMES[app]} 本机连接通道仅在用户点击探测后握手核验；`,
            "尚未探测或核验未通过，暂不标记可用。",
          ),
        },
        detail,
      };
    }
    const evaluation = localConnectors.evaluate(app);
    if (evaluation.state === "unconfigured") {
      // Keep the conservative baseline tier (workbuddy unknown / zcode unsupported) but
      // surface the actionable configuration reason without launching anything.
      return {
        ...baseline,
        reasons: { ...baseline.reasons, background: evaluation.reason },
        detail: evaluation.reason,
      };
    }
    if (evaluation.state === "restricted") {
      return {
        ...baseline,
        capabilities: {
          ...baseline.capabilities,
          tiers: { ...baseline.capabilities.tiers, background: "setup" as const },
        },
        reasons: { ...baseline.reasons, background: evaluation.reason },
        detail: evaluation.reason,
      };
    }
    return {
      ...baseline,
      capabilities: {
        ...baseline.capabilities,
        tiers: { ...baseline.capabilities.tiers, background: "unknown" as const },
      },
      reasons: { ...baseline.reasons, background: evaluation.reason },
      detail: evaluation.reason,
    };
  }

  const ports: AgentLinkRuntimePorts = {
    service,
    discoverMetadata: (selections) => discover(selections),
    verifyApp: (app, selections, sessionUid) => verifyApp(app, selections, sessionUid),
    loadSelections: () => loadSelections(),
    saveSelections: (next) => saveSelections(next),
    validateSelection: (app, input) => validateSelectionAsync(app, input),
    listRemoteDevices: (): readonly LinkRuntimeDevice[] => {
      let nodes: readonly RuntimeNodeView[] = [];
      try {
        const result = options.engine.listRuntimeNodes();
        if (result.ok && Array.isArray(result.data)) nodes = result.data;
      } catch {
        nodes = [];
      }
      const now = currentTimeMs();
      const out: LinkRuntimeDevice[] = [];
      const seen = new Set<string>();
      for (const node of nodes) {
        if (!isRecord(node)) continue;
        const deviceId = typeof node.nodeId === "string" ? node.nodeId : "";
        if (deviceId.length === 0 || deviceId === "local" || !DEVICE_ID_RE.test(deviceId)) continue;
        if (seen.has(deviceId)) continue;
        seen.add(deviceId);
        let online = false;
        let onlineState: LinkRuntimeDevice["onlineState"];
        if (node.enabled !== true) {
          onlineState = "offline";
        } else if (node.lastProbeStatus === "ready") {
          const probedAt = typeof node.lastProbeAt === "string" ? Date.parse(node.lastProbeAt) : Number.NaN;
          const fresh = Number.isFinite(probedAt) && probedAt <= now && now - probedAt <= VERIFICATION_TTL_MS;
          online = fresh;
          onlineState = fresh ? "online" : "unverified";
        } else if (
          node.lastProbeStatus === "offline"
          || node.lastProbeStatus === "error"
          || node.lastProbeStatus === "incompatible"
        ) {
          onlineState = "offline";
        } else {
          onlineState = "unverified";
        }
        out.push({
          deviceId,
          label: typeof node.name === "string" && node.name.length > 0 ? node.name : deviceId,
          online,
          onlineState,
        });
      }
      for (const [deviceId, config] of configuredRemoteBridges) {
        if (seen.has(deviceId)) continue;
        seen.add(deviceId);
        out.push({
          deviceId,
          label: typeof config.label === "string" && config.label.length > 0 ? config.label : deviceId,
          online: false,
          onlineState: "unverified",
        });
      }
      return out;
    },
    isDirectReady: () => relayCleanup?.ready === true,
    isCommandReady: () => commandHandle?.ready === true,
    getHostSession: (sessionUid: string): LinkHostSession | null => {
      const found = lookupHostSessionByUid(sessionUid);
      if (found.kind === "none") return null;
      if (found.kind === "unavailable") throw codedError("UNAVAILABLE", "宿主会话信息暂不可用");
      const session = found.session;
      if (isClosedSession(session)) return null;
      return {
        sessionUid: session.sessionUid,
        cwd: typeof session.cwd === "string" ? session.cwd : "",
      };
    },
    resolveSessionUid: (hostSessionId: string): string | null => {
      const found = lookupHostSessionByHostId(hostSessionId);
      if (found.kind === "session") return found.session.sessionUid;
      if (found.kind === "none") return null;
      // Engine failure, unusable async result, malformed/empty ids, wrong host/session or
      // inactive closed/lost rows are unavailable evidence — never a confirmed "no mapping".
      throw codedError("UNAVAILABLE", "会话映射暂不可用");
    },
    canonicalWorkspace: async (workspace: string, sessionCwd?: string): Promise<string | null> => {
      const rawWorkspace = typeof workspace === "string" && workspace.trim().length > 0 ? workspace.trim() : "";
      if (rawWorkspace.length > 0) return existingDirectory(rawWorkspace);
      const rawCwd = typeof sessionCwd === "string" && sessionCwd.trim().length > 0 ? sessionCwd.trim() : "";
      if (rawCwd.length > 0) return existingDirectory(rawCwd);
      for (const candidate of [...(await registryWorkspaceDirs()), (() => {
        try {
          return homedir();
        } catch {
          return "";
        }
      })()]) {
        const canonical = existingDirectory(candidate);
        if (canonical) return canonical;
      }
      return null;
    },
    deriveProfileId: (app, info) => {
      if (info && info.deviceId !== "local") return remoteBridgePort.deriveProfileId(app, info);
      return deriveProfileIdAsync(app, info?.workspace);
    },
    getAuthorizedNotes: (sessionUid: string): readonly string[] => {
      const notes = readSharedNotesStrict(sessionUid);
      return formatAuthorizedNotes(notes);
    },
    createDriver: (scope: LinkScope, hints: LinkDriverHints) => createDriver(scope, hints),
    readFingerprint: (scope: LinkScope) =>
      isRecord(scope) && scope.deviceId !== "local" ? remoteBridgePort.readFingerprint(scope) : readFingerprint(scope),
    otherAppEvidence: (app: LinkApp) => otherAppEvidenceFor(app),
    isVerifiedStillValid: (scope: LinkScope, fingerprint: string): boolean => {
      if (!isRecord(scope) || scope.deviceId !== "local" || !isLocalConnectorApp(scope.app)) return true;
      if (localPortRouteActive(scope.app)) {
        const workspace = existingDirectory(scope.workspace);
        if (workspace === null || pathKey(workspace) !== pathKey(scope.workspace)) return false;
        const entry = readCurrentLocalPortEntry(scope.app, workspace);
        return entry !== null
          && entry.profileId === scope.profileId
          && entry.fingerprint === fingerprint;
      }
      const proof = connectorStoredProof(scope.app, scope);
      return proof !== null && proof.record.fingerprint === fingerprint;
    },
    remoteBridge: remoteBridgePort,
  };

  const runtime = createAgentLinkRuntime(ports);

  /* --------------------------------- long-lived listeners ---------------------------- */

  // Persistent DSH deletion tombstones (independent of any single driver lifetime). The listener
  // stays installed until assembly disposal, and only the authoritative workspace/session-deleted
  // event writes a tombstone (session/disposed, agent/disposed and api-session/removed never do).
  const offTombstone = onHostEvent("workspace/session-deleted", (event: unknown) => {
    const ids = isRecord(event) && Array.isArray(event.sessionIds) ? event.sessionIds : [];
    recordDshTombstones(ids);
  });

  /* --------------------------------- relay / command / forward ----------------------- */

  relayCleanup = installAgentLinkRelay(ctx as unknown as AgentLinkRelayContext, {
    resolve: (hostSessionId) => runtime.resolveSendBinding(hostSessionId),
    send: (input) => runtime.sendForMode("direct", input),
    onMirrored: (input) => {
      try {
        mirror.recordMirroredAssistant(input);
      } catch {
        /* a mirror write failure must never cause a resend or a second reply */
      }
    },
    // Persisted mapping/binding reads returning unavailable/undefined/malformed/throw are
    // never proof that a session is unbound; only same-moment explicit null or command/self
    // evidence may keep ordinary native handling, even on a cold relay with no lastDirect cache.
    resolutionPolicy: "fail-closed",
  });

  commandHandle = installAgentLinkCommand(ctx, {
    resolve: (hostSessionId) => runtime.resolveSendBinding(hostSessionId),
    send: (input) => runtime.sendForMode("command", input),
  });

  /**
   * Host-trusted WorkBuddy pairing-code request. The code is obtained only from the concrete
   * port's optional workbuddyInvite(workspace) method for the real source session's canonical
   * workspace. It is never derived from status/detail/reason text, never logged, persisted or
   * cached, and returned as a fresh `{ code, expiresAt }` object only.
   */
  async function requestLocalPairingCode(
    app: "workbuddy",
    sessionUid: string,
  ): Promise<AgentLinkLocalPairingCode> {
    if (app !== "workbuddy") {
      throw codedError("INVALID_INPUT", "仅 WorkBuddy 本机连接通道支持请求配对码。");
    }
    if (typeof sessionUid !== "string" || sessionUid.length === 0) {
      throw codedError("INVALID_INPUT", "请求配对码需要真实源会话。");
    }
    if (hostDisposeRequested || runtime.closed) {
      throw codedError("UNAVAILABLE", "本机连接通道已关闭，无法请求配对码。");
    }
    const found = lookupHostSessionByUid(sessionUid);
    if (found.kind === "unavailable") {
      throw codedError("UNAVAILABLE", "宿主会话信息暂不可用，无法请求配对码。");
    }
    if (found.kind === "none") {
      throw codedError("INVALID_INPUT", "源会话不存在，无法请求配对码。");
    }
    if (isClosedSession(found.session)) {
      throw codedError("INVALID_INPUT", "源会话已关闭，无法请求配对码。");
    }
    const workspace = existingDirectory(found.session.cwd);
    if (workspace === null) {
      throw codedError("INVALID_INPUT", "源会话缺少有效的本地工作区，无法请求配对码。");
    }
    const port = injectedLocalPorts.get("workbuddy");
    if (!port || !localPortRouteActive("workbuddy")) {
      throw codedError("UNSUPPORTED", "未配置可用的 WorkBuddy 本机连接通道，无法请求配对码。");
    }
    if (
      hostDisposeRequested
      || localPortClosedApps.has("workbuddy")
      || runtime.closed
    ) {
      throw codedError("UNAVAILABLE", "WorkBuddy 本机连接通道已关闭，无法请求配对码。");
    }
    const rawClosed = injectedLocalPortClosed.get("workbuddy");
    if (rawClosed !== undefined) {
      let closed = true;
      try {
        closed = rawClosed() === true;
      } catch {
        closed = true;
      }
      if (closed) {
        throw codedError("UNAVAILABLE", "WorkBuddy 本机连接通道已关闭，无法请求配对码。");
      }
    }
    const invite = port.workbuddyInvite;
    if (typeof invite !== "function") {
      throw codedError("UNSUPPORTED", "WorkBuddy 本机连接通道未提供配对码入口。");
    }
    let raw: unknown;
    try {
      raw = await invite(workspace);
    } catch (error) {
      throw new Error(safeLocalPortFailureReason(error, "获取 WorkBuddy 配对码失败，请稍后重试。"));
    }
    if (!isRecord(raw)) {
      throw new Error("WorkBuddy 配对码返回格式无效，未返回任何内容。");
    }
    let code: unknown;
    let expiresAt: unknown;
    try {
      code = raw.code;
      expiresAt = raw.expiresAt;
    } catch {
      throw new Error("WorkBuddy 配对码返回格式无效，未返回任何内容。");
    }
    if (
      typeof code !== "string"
      || code.length === 0
      || code.length > 512
      || /[\u0000-\u001f\u007f]/.test(code)
      || typeof expiresAt !== "number"
      || !Number.isFinite(expiresAt)
      || expiresAt <= 0
    ) {
      throw new Error("WorkBuddy 配对码返回格式无效，未返回任何内容。");
    }
    return { code, expiresAt };
  }

  /**
   * Host-trusted WorkBuddy stdio MCP launch setup for the real source session's canonical
   * workspace. Pure computation: never calls invite/probe/current/open, never writes, never
   * caches and never logs. A one-time pairing code is only requested afterwards.
   */
  function workbuddyConnectorSetup(sessionUid: string): AgentLinkWorkBuddyConnectorSetup {
    if (typeof sessionUid !== "string" || sessionUid.length === 0) {
      throw codedError("INVALID_INPUT", "生成接入配置需要真实源会话。");
    }
    if (hostDisposeRequested || runtime.closed) {
      throw codedError("UNAVAILABLE", "本机连接通道已关闭，无法生成接入配置。");
    }
    const found = lookupHostSessionByUid(sessionUid);
    if (found.kind === "unavailable") {
      throw codedError("UNAVAILABLE", "宿主会话信息暂不可用，无法生成接入配置。");
    }
    if (found.kind === "none") {
      throw codedError("INVALID_INPUT", "源会话不存在，无法生成接入配置。");
    }
    if (isClosedSession(found.session)) {
      throw codedError("INVALID_INPUT", "源会话已关闭，无法生成接入配置。");
    }
    const workspace = existingDirectory(found.session.cwd);
    if (workspace === null) {
      throw codedError("INVALID_INPUT", "源会话缺少有效的本地工作区，无法生成接入配置。");
    }
    const port = injectedLocalPorts.get("workbuddy");
    if (!port || !localPortRouteActive("workbuddy")) {
      throw codedError("UNSUPPORTED", "未配置可用的 WorkBuddy 本机连接通道，无法生成接入配置。");
    }
    if (
      hostDisposeRequested
      || localPortClosedApps.has("workbuddy")
      || runtime.closed
    ) {
      throw codedError("UNAVAILABLE", "WorkBuddy 本机连接通道已关闭，无法生成接入配置。");
    }
    const rawClosed = injectedLocalPortClosed.get("workbuddy");
    if (rawClosed !== undefined) {
      let closed = true;
      try {
        closed = rawClosed() === true;
      } catch {
        closed = true;
      }
      if (closed) {
        throw codedError("UNAVAILABLE", "WorkBuddy 本机连接通道已关闭，无法生成接入配置。");
      }
    }
    const root = injectedLocalPortRoots.get("workbuddy");
    let args: string[] | null = null;
    if (typeof root === "string" && root.length > 0) {
      args = buildWorkBuddyConnectorArgs({ root }, workspace);
    }
    if (args === null || typeof root !== "string") {
      throw codedError("UNSUPPORTED", "WorkBuddy 本机连接器启动脚本不可用");
    }
    return { command: resolveWorkBuddyNodeCommand(), args, root, workspace };
  }

  /* ------------------------------ opt-in session bridge ------------------------------ */

  let sessionBridgeManager: SessionBridgeManager | null = null;

  /** Explicit test seam first, then a sibling of the injected WorkBuddy root; otherwise null. */
  function sessionBridgeBaseRoot(): string | null {
    try {
      const explicit = options.sessionBridgeRoot;
      if (typeof explicit === "string" && explicit.trim().length > 0 && isAbsolute(explicit.trim())) {
        return explicit.trim();
      }
    } catch {
      /* ignore */
    }
    try {
      const wbRoot = injectedLocalPortRoots.get("workbuddy");
      if (typeof wbRoot === "string" && wbRoot.length > 0) {
        const parent = dirname(wbRoot);
        if (parent.length > 0 && parent !== wbRoot) return join(parent, "session-bridge");
      }
    } catch {
      /* ignore */
    }
    return null;
  }

  /** Lazily create the manager; no directory is touched until a bridge route is called. */
  function getSessionBridgeManager(): SessionBridgeManager | null {
    if (sessionBridgeManager !== null) return sessionBridgeManager;
    const baseRoot = sessionBridgeBaseRoot();
    if (baseRoot === null) return null;
    try {
      sessionBridgeManager = createSessionBridgeManager({
        baseRoot,
        nodeCommand: resolveBridgeNodeCommand(),
      });
    } catch {
      sessionBridgeManager = null;
    }
    return sessionBridgeManager;
  }

  function sessionBridgeAppOf(raw: unknown): LinkSessionBridgeApp {
    if (raw !== "antigravity" && raw !== "zcode") {
      throw codedError("INVALID_INPUT", "本机桥接只支持 Antigravity 或 ZCode。");
    }
    return raw;
  }

  /**
   * Defense in depth for direct `routePorts` callers: the fallback bridge is local-only. Refuse
   * any missing or non-local device before workspace resolution, manager lookup or side effects.
   */
  function requireLocalSessionBridgeDevice(input: unknown): void {
    if (!isRecord(input) || input.deviceId !== "local") {
      throw codedError("UNSUPPORTED", "本机桥接备选仅支持本机设备，不能对远端设备操作。");
    }
  }

  function resolveSessionBridgeWorkspace(sessionUid: unknown, activity: string): string {
    if (typeof sessionUid !== "string" || sessionUid.length === 0) {
      throw codedError("INVALID_INPUT", `${activity}需要真实源会话。`);
    }
    if (hostDisposeRequested || runtime.closed) {
      throw codedError("UNAVAILABLE", `本机桥接通道已关闭，暂时无法${activity}。`);
    }
    const found = lookupHostSessionByUid(sessionUid);
    if (found.kind === "unavailable") {
      throw codedError("UNAVAILABLE", `宿主会话信息暂不可用，无法${activity}。`);
    }
    if (found.kind === "none") {
      throw codedError("INVALID_INPUT", `源会话不存在，无法${activity}。`);
    }
    if (isClosedSession(found.session)) {
      throw codedError("INVALID_INPUT", `源会话已关闭，无法${activity}。`);
    }
    const workspace = existingDirectory(found.session.cwd);
    if (workspace === null) {
      throw codedError("INVALID_INPUT", `源会话缺少有效的本地工作区，无法${activity}。`);
    }
    return workspace;
  }

  const routePorts: AgentLinkHostRoutePorts = {
    catalog: async (input) => {
      try {
        return await runtime.handle.catalog(input);
      } catch (error) {
        throw toRoutePortError(error);
      }
    },
    probe: async (input) => {
      try {
        return await runtime.handle.probe(input);
      } catch (error) {
        throw toRoutePortError(error);
      }
    },
    requestLocalPairingCode,
    workbuddyConnectorSetup,
    workbuddyPairing: async (input) => {
      const sessionUid = isRecord(input) && typeof input.sessionUid === "string" ? input.sessionUid : "";
      // Setup must succeed before any one-time code is requested or rotated.
      const setup = workbuddyConnectorSetup(sessionUid);
      const issued = await requestLocalPairingCode("workbuddy", sessionUid);
      // Pure text/JSON construction only: nothing here writes WorkBuddy's files or calls its tools.
      // The one-time code appears only inside the two prompts; the generated mcpJson never has it.
      const guide = buildWorkBuddyPairingGuide({
        code: issued.code,
        command: setup.command,
        args: setup.args,
        workspace: setup.workspace,
        homeDir: homedir(),
      });
      return {
        code: issued.code,
        expiresAt: issued.expiresAt,
        command: setup.command,
        args: [...setup.args],
        root: setup.root,
        workspace: setup.workspace,
        mcpJson: guide.mcpJson,
        mcpConfigPath: guide.mcpConfigPath,
        setupPrompt: guide.setupPrompt,
        pairRunPrompt: guide.pairRunPrompt,
        reconnectPrompt: guide.reconnectPrompt,
      };
    },
    sessionBridgeGuide: async (input) => {
      requireLocalSessionBridgeDevice(input);
      const app = sessionBridgeAppOf(isRecord(input) ? input.app : undefined);
      const workspace = resolveSessionBridgeWorkspace(
        isRecord(input) ? input.sessionUid : undefined,
        "生成 MCP 接入指令",
      );
      if (hostDisposeRequested || runtime.closed) {
        throw codedError("UNAVAILABLE", "本机桥接通道已关闭，暂时无法生成接入指令。");
      }
      const manager = getSessionBridgeManager();
      if (manager === null) {
        throw codedError("UNSUPPORTED", "本机桥接存储目录不可用，暂时无法生成接入指令。");
      }
      try {
        const guide = await manager.guide({ app, workspace, homeDir: homedir() });
        return {
          app: guide.app,
          workspace: guide.workspace,
          mcpName: guide.mcpName,
          command: guide.command,
          args: [...guide.args],
          mcpConfigPath: guide.mcpConfigPath,
          uiEntry: guide.uiEntry,
          activationNote: guide.activationNote,
          mcpJson: guide.mcpJson,
          code: guide.code,
          expiresAt: guide.expiresAt,
          setupPrompt: guide.setupPrompt,
          pairRunPrompt: guide.pairRunPrompt,
          resumePrompt: guide.resumePrompt,
        } satisfies LinkSessionBridgeGuide;
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        if (message.includes("启动脚本不可用")) {
          throw codedError("UNSUPPORTED", "本机桥接启动脚本不可用，无法生成接入指令。");
        }
        throw error;
      }
    },
    sessionBridgeStatus: async (input) => {
      requireLocalSessionBridgeDevice(input);
      const app = sessionBridgeAppOf(isRecord(input) ? input.app : undefined);
      const workspace = resolveSessionBridgeWorkspace(
        isRecord(input) ? input.sessionUid : undefined,
        "检查连接状态",
      );
      if (hostDisposeRequested || runtime.closed) {
        throw codedError("UNAVAILABLE", "本机桥接通道已关闭，暂时无法检查连接状态。");
      }
      const manager = getSessionBridgeManager();
      if (manager === null) {
        throw codedError("UNSUPPORTED", "本机桥接存储目录不可用，暂时无法检查连接状态。");
      }
      try {
        const status = await manager.status({ app, workspace });
        return {
          app,
          workspace,
          state: status.state,
          detail: status.detail,
        } satisfies LinkSessionBridgeStatus;
      } catch {
        throw codedError("UNAVAILABLE", "检查连接状态失败，请稍后重试。");
      }
    },
    sessionBridgeSend: async (input) => {
      requireLocalSessionBridgeDevice(input);
      const app = sessionBridgeAppOf(isRecord(input) ? input.app : undefined);
      const workspace = resolveSessionBridgeWorkspace(
        isRecord(input) ? input.sessionUid : undefined,
        "发送任务",
      );
      if (hostDisposeRequested || runtime.closed) {
        throw codedError("UNAVAILABLE", "本机桥接通道已关闭，暂时无法发送任务。");
      }
      const requestId = isRecord(input) && typeof input.requestId === "string" ? input.requestId : "";
      const text = isRecord(input) && typeof input.text === "string" ? input.text : "";
      if (!/^[A-Za-z0-9._:-]{1,128}$/.test(requestId)) {
        throw codedError("INVALID_INPUT", "requestId 不合法。");
      }
      if (
        text.length === 0
        || text.length > 32_000
        || text.trim().length === 0
        || text.includes("\u0000")
      ) {
        throw codedError("INVALID_INPUT", "任务内容不合法。");
      }
      const manager = getSessionBridgeManager();
      if (manager === null) {
        throw codedError("UNSUPPORTED", "本机桥接存储目录不可用，暂时无法发送任务。");
      }
      let result: SessionBridgeTaskResult;
      try {
        result = await manager.submitTask({ app, workspace, requestId, text });
      } catch {
        throw codedError("UNAVAILABLE", "发送任务失败，请稍后重试。");
      }
      if (result.status === "completed") {
        return {
          status: "completed",
          reply: result.reply ?? "",
        } satisfies LinkSessionBridgeSendResult;
      }
      return {
        status: result.status,
        reason: result.reason ?? "rejected",
      } satisfies LinkSessionBridgeSendResult;
    },
    sessionBridgeReset: async (input) => {
      requireLocalSessionBridgeDevice(input);
      const app = sessionBridgeAppOf(isRecord(input) ? input.app : undefined);
      const workspace = resolveSessionBridgeWorkspace(
        isRecord(input) ? input.sessionUid : undefined,
        "重置配对",
      );
      if (hostDisposeRequested || runtime.closed) {
        throw codedError("UNAVAILABLE", "本机桥接通道已关闭，暂时无法重置配对。");
      }
      const manager = getSessionBridgeManager();
      if (manager === null) {
        throw codedError("UNSUPPORTED", "本机桥接存储目录不可用，暂时无法重置配对。");
      }
      try {
        await manager.resetPairing({ app, workspace });
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        if (message.includes("执行中")) throw codedError("TARGET_BUSY", message);
        throw codedError("UNAVAILABLE", "重置本机桥接配对失败，请稍后重试。");
      }
      return { app, reset: true } satisfies LinkSessionBridgeResetResult;
    },
    binding: async (input) => {
      try {
        return await runtime.handle.binding(input);
      } catch (error) {
        throw toRoutePortError(error);
      }
    },
    targets: async (input) => {
      try {
        return await runtime.handle.targets(input);
      } catch (error) {
        throw toRoutePortError(error);
      }
    },
    bind: async (input, attribution) => {
      try {
        const result = await runtime.handle.bind(
          input,
          attribution as unknown as Readonly<Record<string, unknown>> | undefined,
        );
        if (result.binding === null) {
          // HTTP `/bind` mode:self is an unbind and answers `{binding:null}`. Direct routePorts
          // callers (and host wiring) must observe the same successful return-to-self contract
          // instead of reporting UNKNOWN after the persistent unbind already happened.
          if (input?.mode === "self") return { binding: null } as unknown as LinkBindResult;
          throw codedError("UNKNOWN", "绑定后未返回有效绑定。");
        }
        return { binding: result.binding };
      } catch (error) {
        throw toRoutePortError(error);
      }
    },
    unbind: async (input) => {
      try {
        return await runtime.handle.unbind(input);
      } catch (error) {
        throw toRoutePortError(error);
      }
    },
    clear: async (input) => {
      try {
        return await runtime.handle.clear(input);
      } catch (error) {
        throw toRoutePortError(error);
      }
    },
    observe: async (input) => {
      try {
        return await runtime.handle.observe(input);
      } catch (error) {
        throw toRoutePortError(error);
      }
    },
    ...(bridgeToken !== null
      ? {
          bridgeRpc: (input: { readonly body: unknown; readonly headers: Record<string, string> }) =>
            bridgeRpcPort(input),
        }
      : {}),
  };

  const agentLinkForward: AgentLinkForwardPort = {
    resolve(sessionUid: string): AgentLinkForwardSummary | null {
      try {
        const rawBinding: unknown = service.getBinding(sessionUid);
        if (consumeUnusableThenable(rawBinding)) return null;
        if (!rawBinding || !isRecord(rawBinding)) return null;
        const binding = rawBinding as unknown as AgentLinkBinding;
        if (binding.mode === "self") return null;
        if (INACTIVE_BINDING_STATUSES.has(binding.status)) return null;
        return {
          app: binding.app,
          mode: binding.mode,
          generation: binding.generation,
          title: binding.title ?? "",
          deviceId: binding.deviceId,
        };
      } catch {
        return null;
      }
    },
    send(input) {
      return runtime.sendForMode("direct", input);
    },
  };

  /* --------------------------------- dispose ----------------------------------------- */

  let disposePromise: Promise<void> | null = null;

  function dispose(): Promise<void> {
    if (disposePromise) return disposePromise;
    hostDisposeRequested = true;
    // Synchronous teardown first: stop every listener and handle before the caller may close
    // the control database. In-flight async driver shutdown follows.
    const errors: unknown[] = [];
    try {
      offTombstone();
    } catch (error) {
      errors.push(error);
    }
    try {
      relayCleanup?.();
    } catch (error) {
      errors.push(error);
    }
    try {
      commandHandle?.dispose();
    } catch (error) {
      errors.push(error);
    }
    disposePromise = (async () => {
      try {
        await runtime.dispose();
      } catch (error) {
        // Keep cleaning host-owned resources, but never report success while runtime cleanup
        // (including in-flight lease drain or driver close) has failed.
        errors.push(error);
      }
      // Runtime owns every driver returned through createDriver and closes each exact instance
      // once after its leases drain. Host only drops its synchronous lookup maps afterwards;
      // it must not call driver.close() a second time (or early, while observe still runs).
      driverPool.clear();
      acpDriverFingerprints.clear();
      for (const [app, port] of injectedLocalPorts) {
        localPortClosedApps.add(app);
        try {
          await port.close();
        } catch (error) {
          errors.push(error);
        }
      }
      if (sessionBridgeManager !== null) {
        try {
          await sessionBridgeManager.disposeAll();
        } catch (error) {
          errors.push(error);
        }
      }
      if (ownedAcpPool !== null) {
        try {
          await ownedAcpPool.shutdown();
        } catch (error) {
          errors.push(error);
        }
      }
      const bridgeDrivers = [...bridgeDshDrivers.values()];
      bridgeDshDrivers.clear();
      for (const driver of bridgeDrivers) {
        try {
          await driver.close?.();
        } catch (error) {
          errors.push(error);
        }
      }
      const tunnelDevices = new Set<string>([
        ...pendingRemoteTunnels.keys(),
        ...remoteTunnels.keys(),
        ...remoteTunnelEpochs.keys(),
      ]);
      pendingRemoteTunnels.clear();
      for (const deviceId of tunnelDevices) nextRemoteTunnelEpoch(deviceId);
      remoteTunnelAuthBlocked.clear();
      const tunnels = [...remoteTunnels.values()];
      remoteTunnels.clear();
      for (const item of tunnels) {
        try {
          await closeRemoteTunnelBounded(item.tunnel);
        } catch (error) {
          errors.push(error);
        }
      }
      const sessions = [...remoteSessions.values()];
      remoteSessions.clear();
      for (const item of sessions) {
        try {
          await item.session.close();
        } catch (error) {
          errors.push(error);
        }
      }
      remoteVerifiedScopes.clear();
      if (errors.length > 0) {
        throw new AggregateError(errors, "Agent Link 宿主清理未全部完成。");
      }
    })();
    return disposePromise;
  }

  return {
    service,
    runtime,
    routePorts,
    agentLinkForward,
    mirror,
    relayCleanup,
    commandHandle,
    directReady: () => relayCleanup?.ready === true,
    commandReady: () => commandHandle?.ready === true,
    dispose,
  };
}
