/**
 * SuperFish "tool carrier BOT" — first real read-only bridge slice.
 *
 * `ToolCarrierCore` (see `tool-carrier.ts`) is a self-contained authorization
 * state machine with a fixture-only manifest. This module is the narrow bridge
 * between that core and real, read-only SuperFish engine reads. It is
 * deliberately NOT wired into `index.ts`, HTTP routes, the database schema or
 * any model/LLM adapter: the trusted host creates one broker, registers
 * grants, and calls `invokeForCompanion` with a request assembled from the
 * authenticated Companion/channel context.
 *
 * Trust boundary:
 *  - `CarrierBroker` methods are HOST-ONLY. Grants, one-time tokens, issued
 *    `ToolCall` envelopes and audit snapshots must never be handed to the
 *    Companion or embedded in a model prompt. The model-facing data is the
 *    returned `ToolResult` only.
 *  - `brokerBotId` is bound at construction (the channel-authenticated carrier
 *    BOT identity). A request body can never choose or override it.
 *  - The executor talks to exactly one injected `CarrierReadPort`. The port
 *    exposes two real read methods (`listProjects`, `getHealth`) and no write
 *    or generic query/proxy surface.
 *  - `createEngineCarrierReadPort` is the production adapter. It maps real
 *    engine rows onto the small public projection here (dropping rootPath,
 *    roots, dataDir, databases, checkedAt, etc.). The bridge compiles the
 *    evidence again from explicit allowlisted fields and bounded sizes.
 *  - Only two read-only tools are executable: `project.summary`
 *    (scope `project:read`) and `system.health` (scope `system:read`).
 *    Optional `confirmationTools` are write-class declarations that can only
 *    yield `NEEDS_OWNER_CONFIRMATION`; they are never executed.
 *  - Results are bounded by `ToolCarrierCore`'s manifest limits (field
 *    allowlist, string/array clipping, total JSON budget). Project titles and
 *    labels are untrusted tool data, never composed into `summary`.
 */
import { randomBytes } from "node:crypto";
import type { SuperfishEngine } from "../domain/engine.ts";
import {
  ToolCarrierCore,
  ToolCarrierError,
  type PreparedToolCall,
  type SanitizedToolCall,
  type SanitizedToolContext,
  type ToolAuditEvent,
  type ToolCall,
  type ToolCarrierCoreOptions,
  type ToolGrant,
  type ToolManifestEntry,
  type ToolRawOutput,
  type ToolResult,
  type ToolResultCode,
} from "./tool-carrier.ts";

// ---------------------------------------------------------------------------
// Public constants
// ---------------------------------------------------------------------------

export const CARRIER_TOOL_PROJECT_SUMMARY = "project.summary" as const;
export const CARRIER_TOOL_SYSTEM_HEALTH = "system.health" as const;
export const CARRIER_SCOPE_PROJECT_READ = "project:read" as const;
export const CARRIER_SCOPE_SYSTEM_READ = "system:read" as const;
/** Fixed provenance reference for `system.health` (there is no resource id). */
export const CARRIER_SOURCE_SYSTEM_HEALTH = "system:health" as const;

export const CARRIER_BRIDGE_LIMITS = Object.freeze({
  projectSummaryDefaultLimit: 10,
  projectSummaryMaxLimit: 20,
  projectIdChars: 128,
  summaryChars: 256,
  projectSummaryMaxResultChars: 8192,
  systemHealthMaxResultChars: 512,
});

const MAX_ID_CHARS = 128;
const PROJECT_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
const UNISSUED_TOKEN_PLACEHOLDER = "host-unissued-call-placeholder";

const PROJECT_STATUSES: readonly CarrierProjectStatus[] = Object.freeze(["active", "paused", "archived"]);
const PROGRESS_STATES: readonly CarrierProgressState[] = Object.freeze(["not_started", "in_progress", "done"]);
const WRITE_TOOL_KINDS: readonly CarrierWriteToolKind[] = Object.freeze(["write", "approval", "publish", "control"]);

// ---------------------------------------------------------------------------
// Narrow read port
// ---------------------------------------------------------------------------

export type CarrierProjectStatus = "active" | "paused" | "archived";
export type CarrierProgressState = "not_started" | "in_progress" | "done";
export type CarrierHealthStatus = "ok" | "degraded";

/** Exact subset of `HonestProgress` (`src/domain/projects.ts`) exposed publicly. */
export interface CarrierProjectProgress {
  readonly state: CarrierProgressState;
  readonly label: string;
  readonly fraction: number | null;
  readonly totalLeaves: number;
  readonly doneLeaves: number;
  readonly activeLeaves: number;
  readonly blockedLeaves: number;
}

/**
 * Public project projection. `title` is the real `ProjectSummaryView.name`;
 * paths, roots, bot ids and every other engine field are intentionally absent.
 */
export interface CarrierProjectRecord {
  readonly projectId: string;
  readonly title: string;
  readonly status: CarrierProjectStatus;
  readonly progress: CarrierProjectProgress;
  readonly updatedAt: string;
}

/** Public system-health projection: only status/healthy/edition. */
export interface CarrierHealthRecord {
  readonly status: CarrierHealthStatus;
  readonly healthy: boolean;
  readonly edition: string;
}

/** Result-shape of the real engine `DomainResult<T>` minus any free-text message. */
export type CarrierReadResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly code: string };

/**
 * The ONLY surface the executor may call. It has two synchronous read methods
 * and no write/query/exec/proxy method. Add a method only together with a new
 * reviewed read-only tool and a real engine adapter.
 */
export interface CarrierReadPort {
  listProjects(): CarrierReadResult<readonly CarrierProjectRecord[]>;
  getHealth(): CarrierReadResult<CarrierHealthRecord>;
}

/**
 * Production adapter over the real `SuperfishEngine` read methods
 * `listProjects()` and `getHealth()`. Both are synchronous, pure reads.
 *
 * The engine returns much richer rows (rootPath, roots, dataDir, database
 * details, ...). This adapter is a default-deny projection: it copies only the
 * public fields above and never forwards engine error messages.
 */
export function createEngineCarrierReadPort(
  engine: Pick<SuperfishEngine, "listProjects" | "getHealth">,
): CarrierReadPort {
  if (
    engine === null
    || typeof engine !== "object"
    || typeof engine.listProjects !== "function"
    || typeof engine.getHealth !== "function"
  ) {
    throw new ToolCarrierError(
      "INVALID_OPTIONS",
      "createEngineCarrierReadPort requires engine.listProjects and engine.getHealth.",
    );
  }
  return Object.freeze({
    listProjects(): CarrierReadResult<readonly CarrierProjectRecord[]> {
      const result = engine.listProjects();
      if (!result.ok) {
        return Object.freeze({
          ok: false as const,
          code: sanitizePortErrorCode(result.code, "PROJECT_LIST_FAILED"),
        });
      }
      const projects: CarrierProjectRecord[] = result.data.map((project) => ({
        projectId: project.projectId,
        title: project.name,
        status: project.status,
        progress: {
          state: project.progress.state,
          label: project.progress.label,
          fraction: project.progress.fraction,
          totalLeaves: project.progress.totalLeaves,
          doneLeaves: project.progress.doneLeaves,
          activeLeaves: project.progress.activeLeaves,
          blockedLeaves: project.progress.blockedLeaves,
        },
        updatedAt: project.updatedAt,
      }));
      return Object.freeze({ ok: true as const, data: Object.freeze(projects) });
    },
    getHealth(): CarrierReadResult<CarrierHealthRecord> {
      const result = engine.getHealth();
      if (!result.ok) {
        return Object.freeze({
          ok: false as const,
          code: sanitizePortErrorCode(result.code, "HEALTH_FAILED"),
        });
      }
      const healthy = result.data.ok === true;
      return Object.freeze({
        ok: true as const,
        data: Object.freeze({
          status: healthy ? ("ok" as const) : ("degraded" as const),
          healthy,
          edition: result.data.edition,
        }),
      });
    },
  });
}

// ---------------------------------------------------------------------------
// Manifest (exactly two real read-only tools)
// ---------------------------------------------------------------------------

const PROJECT_SUMMARY_RESULT_FIELDS: readonly string[] = Object.freeze([
  "count",
  "totalProjects",
  "projects",
  "projectId",
  "title",
  "status",
  "progress",
  "updatedAt",
  "state",
  "label",
  "fraction",
  "totalLeaves",
  "doneLeaves",
  "activeLeaves",
  "blockedLeaves",
]);

const READ_MANIFEST: readonly ToolManifestEntry[] = Object.freeze([
  Object.freeze({
    name: CARRIER_TOOL_PROJECT_SUMMARY,
    kind: "read" as const,
    readOnly: true,
    allowedScopes: Object.freeze([CARRIER_SCOPE_PROJECT_READ]),
    resultFields: PROJECT_SUMMARY_RESULT_FIELDS,
    maxResultChars: CARRIER_BRIDGE_LIMITS.projectSummaryMaxResultChars,
    maxSummaryChars: CARRIER_BRIDGE_LIMITS.summaryChars,
    maxResultItems: CARRIER_BRIDGE_LIMITS.projectSummaryMaxLimit,
  }),
  Object.freeze({
    name: CARRIER_TOOL_SYSTEM_HEALTH,
    kind: "read" as const,
    readOnly: true,
    allowedScopes: Object.freeze([CARRIER_SCOPE_SYSTEM_READ]),
    resultFields: Object.freeze(["status", "healthy", "edition"]),
    maxResultChars: CARRIER_BRIDGE_LIMITS.systemHealthMaxResultChars,
    maxSummaryChars: CARRIER_BRIDGE_LIMITS.summaryChars,
    maxResultItems: 1,
  }),
]);

/** Frozen authoritative manifest for the first read-only slice. */
export const CARRIER_BRIDGE_MANIFEST_V1: readonly ToolManifestEntry[] = Object.freeze(
  READ_MANIFEST.map((entry) => deepFreeze(entry)),
);

export type CarrierWriteToolKind = "write" | "approval" | "publish" | "control";

/**
 * Optional declaration of a write-class tool for the confirmation gate. It can
 * only produce `NEEDS_OWNER_CONFIRMATION` (there is no confirmation channel in
 * this phase and no write executor); it can never execute.
 */
export interface CarrierConfirmationTool {
  readonly name: string;
  readonly kind: CarrierWriteToolKind;
  readonly allowedScopes: readonly string[];
}

// ---------------------------------------------------------------------------
// Host-facing broker types
// ---------------------------------------------------------------------------

/** Companion-originated request as prepared by the trusted host. No token. */
export type CarrierCallRequest = Omit<PreparedToolCall, "brokerBotId">;

/**
 * Host-only backend contract used by `CarrierBroker`. The in-memory
 * `ToolCarrierCore` and a durable adapter (for example `PersistentToolCarrier`)
 * both implement this surface. `listAudit` deliberately returns the core-shaped
 * view; the runtime exposes the durable sequence-bearing view separately.
 */
export interface CarrierBrokerBackend {
  registerGrant(grant: ToolGrant): ToolGrant;
  revokeGrant(grantId: string, version?: number): boolean;
  issueOneTimeToken(prepared: PreparedToolCall): ToolCall;
  invoke(call: ToolCall): Promise<ToolResult>;
  listAudit(): readonly ToolAuditEvent[];
}

export interface CarrierBrokerOptions {
  /** Narrow read port; production uses `createEngineCarrierReadPort(engine)`. */
  readonly port: CarrierReadPort;
  /** Channel-authenticated carrier BOT id. Never taken from model/request text. */
  readonly brokerBotId: string;
  /** Fixture clock (ms). Defaults to Date.now. Inject a fixed clock in tests. */
  readonly now?: () => number;
  /** Optional host token factory; default emits a CSPRNG base64url handle. */
  readonly tokenFactory?: () => string;
  /** One-time token lifetime in ms (core default 60000, 1..3600000). */
  readonly tokenTtlMs?: number;
  /** Optional write-class declarations that only yield confirmation gates. */
  readonly confirmationTools?: readonly CarrierConfirmationTool[];
  /**
   * HOST-ONLY advanced hook: replace the in-memory core with a durable backend
   * built from the bridge's authoritative manifest/executor. Only pass a
   * trusted factory (for example the tool-carrier runtime's SQLite adapter).
   * A custom backend must preserve core-equivalent grant, token, replay and
   * audit semantics. Requests/model text must never influence this hook.
   */
  readonly createBackend?: (options: ToolCarrierCoreOptions) => CarrierBrokerBackend;
}

type ProjectSummaryArgs = { readonly limit?: number; readonly projectId?: string };
type ArgsParseResult =
  | { readonly ok: true; readonly value: ProjectSummaryArgs }
  | { readonly ok: false };

/** Codes thrown by core.issueOneTimeToken that core.invoke can reproduce + audit. */
const PRE_ISSUE_AUDITABLE_CODES: ReadonlySet<ToolResultCode> = new Set<ToolResultCode>([
  "UNKNOWN_TOOL",
  "NEEDS_OWNER_CONFIRMATION",
  "TOOL_NOT_READ_ONLY",
  "GRANT_NOT_FOUND",
  "GRANT_REVOKED",
  "GRANT_EXPIRED",
  "GRANT_VERSION_MISMATCH",
  "OWNER_MISMATCH",
  "BROKER_MISMATCH",
  "TOOL_NOT_GRANTED",
  "SCOPE_NOT_GRANTED",
  "SCOPE_NOT_ALLOWED",
  "INVALID_CALL",
  "INVALID_CALLER",
  "INVALID_REQUEST",
  "INVALID_SCOPE",
  "INVALID_ARGUMENTS",
  "UNSUPPORTED_SCHEMA",
]);

// ---------------------------------------------------------------------------
// CarrierBroker
// ---------------------------------------------------------------------------

/**
 * Host-only facade: the narrow real read-only manifest + `ToolCarrierCore`.
 *
 * Typical trusted-host use:
 *   const broker = createCarrierBroker({ port, brokerBotId: "bot-carrier" });
 *   broker.registerGrant(grant);                  // host-only, from owner approval
 *   const result = await broker.invokeForCompanion(request); // structured ToolResult
 *   const audit = broker.listAudit();             // frozen, redacted by core
 *
 * Low-level host-only methods `issueToken` / `invokeIssuedCall` expose the
 * core's one-time-token lifecycle for callers that must bind a token to a
 * transport before presenting it. The token still never belongs in model text.
 */
export class CarrierBroker {
  readonly #core: CarrierBrokerBackend;
  readonly #port: CarrierReadPort;
  readonly #brokerBotId: string;

  constructor(options: CarrierBrokerOptions) {
    if (!isPlainRecord(options)) {
      throw new ToolCarrierError("INVALID_OPTIONS", "Carrier broker options must be a plain object.");
    }
    const port = options.port;
    if (
      port === null
      || typeof port !== "object"
      || typeof port.listProjects !== "function"
      || typeof port.getHealth !== "function"
    ) {
      throw new ToolCarrierError(
        "INVALID_OPTIONS",
        "Carrier broker requires a read port with listProjects() and getHealth().",
      );
    }
    const brokerBotId = options.brokerBotId;
    if (!isBoundedText(brokerBotId, MAX_ID_CHARS)) {
      throw new ToolCarrierError("INVALID_OPTIONS", "brokerBotId must be a bounded non-empty string.");
    }
    const manifest = buildBrokerManifest(options.confirmationTools);
    this.#port = port;
    this.#brokerBotId = brokerBotId;
    const coreOptions: ToolCarrierCoreOptions = {
      manifest,
      executor: {
        execute: (call, context) => this.#execute(call, context),
      },
      ...(options.now !== undefined ? { now: options.now } : {}),
      tokenFactory: options.tokenFactory ?? defaultTokenFactory,
      ...(options.tokenTtlMs !== undefined ? { tokenTtlMs: options.tokenTtlMs } : {}),
    };
    if (options.createBackend !== undefined) {
      if (typeof options.createBackend !== "function") {
        throw new ToolCarrierError("INVALID_OPTIONS", "createBackend must be a function when provided.");
      }
      const backend = options.createBackend(coreOptions);
      if (
        backend === null
        || typeof backend !== "object"
        || typeof backend.registerGrant !== "function"
        || typeof backend.revokeGrant !== "function"
        || typeof backend.issueOneTimeToken !== "function"
        || typeof backend.invoke !== "function"
        || typeof backend.listAudit !== "function"
      ) {
        throw new ToolCarrierError("INVALID_OPTIONS", "createBackend returned an invalid carrier backend.");
      }
      this.#core = backend;
    } else {
      this.#core = new ToolCarrierCore(coreOptions);
    }
  }

  /** Channel-authenticated carrier identity this broker acts as. */
  get brokerBotId(): string {
    return this.#brokerBotId;
  }

  /** HOST-ONLY: register a grant or a strictly newer revision of one. */
  registerGrant(grant: ToolGrant): ToolGrant {
    return this.#core.registerGrant(grant);
  }

  /** HOST-ONLY: revoke the current grant revision (or only `version`). */
  revokeGrant(grantId: string, version?: number): boolean {
    return this.#core.revokeGrant(grantId, version);
  }

  /** Frozen snapshot of the core's append-only permission audit. */
  listAudit(): readonly ToolAuditEvent[] {
    return this.#core.listAudit();
  }

  /**
   * HOST-ONLY low-level token issuance. Fills `brokerBotId` from this broker's
   * trusted identity. Throws `ToolCarrierError` for policy denial; the primary
   * `invokeForCompanion` path turns those into structured audited results.
   * The returned token-bearing envelope must stay on the host side.
   */
  issueToken(request: CarrierCallRequest): ToolCall {
    const prepared = this.#withBrokerIdentity(request);
    if (prepared === null) {
      throw new ToolCarrierError("INVALID_CALL", "Call request must be a plain data object.");
    }
    return this.#core.issueOneTimeToken(prepared as unknown as PreparedToolCall);
  }

  /**
   * Primary trusted-host entry point. Mints the one-time token internally,
   * enforces the per-tool argument schema before touching the port, and
   * returns the core's structured `ToolResult` (success / denied /
   * confirmation_required / error). Policy and authorization denials are
   * audited by core; the read port is never called for them. The only
   * exceptions are issuance-only core errors that have no audited invoke
   * path (`INVALID_HOST_TOKEN`, `GRANT_ONE_TIME_EXHAUSTED`, clock/config
   * errors): those propagate as `ToolCarrierError` to the trusted host. A
   * one-time grant can still be exhausted as an audited denial through the
   * low-level `issueToken`/`invokeIssuedCall` pair.
   *
   * `request.caller` and `request.scope` are host-derived; never pass raw
   * model-authored identity fields here.
   */
  async invokeForCompanion(request: CarrierCallRequest): Promise<ToolResult> {
    const prepared = this.#withBrokerIdentity(request);
    if (prepared === null) {
      // Non-plain/accessor-bearing envelope: let core reject descriptor-safely.
      return this.#core.invoke(request as unknown as ToolCall);
    }
    let call: ToolCall;
    try {
      call = this.#core.issueOneTimeToken(prepared as unknown as PreparedToolCall);
    } catch (error) {
      if (error instanceof ToolCarrierError && PRE_ISSUE_AUDITABLE_CODES.has(error.code)) {
        // Re-enter core.invoke with an unissued placeholder token so core's
        // own authorization/write-gate checks produce the same denial code and
        // append the audit event (real brokerBotId/onBehalfOf/argsDigest).
        // No token is consumed and the executor is never reached for these.
        return this.#core.invoke(withUnissuedToken(prepared));
      }
      // INVALID_HOST_TOKEN, GRANT_ONE_TIME_EXHAUSTED and clock/config errors
      // have no audited core.invoke path; they propagate to the host as-is.
      throw error;
    }
    return this.invokeIssuedCall(call);
  }

  /**
   * Consume a host-issued call and return its structured result. Applies the
   * bridge's strict argument policy before core invokes the executor; an
   * argument rejection is routed through `core.invoke` so the denial is
   * audited (code INVALID_ARGUMENTS, zero executor/port calls).
   */
  async invokeIssuedCall(call: ToolCall): Promise<ToolResult> {
    const tool = readOwnDataField(call, "tool");
    if (tool === CARRIER_TOOL_PROJECT_SUMMARY || tool === CARRIER_TOOL_SYSTEM_HEALTH) {
      const args = readOwnDataField(call, "arguments");
      const valid = tool === CARRIER_TOOL_PROJECT_SUMMARY
        ? parseProjectSummaryArgs(args).ok
        : parseSystemHealthArgs(args);
      if (!valid) {
        const rejected = withRejectedArguments(call);
        if (rejected !== null) {
          return this.#core.invoke(rejected as unknown as ToolCall);
        }
      }
    }
    return this.#core.invoke(call);
  }

  #withBrokerIdentity(request: unknown): Record<string, unknown> | null {
    const copy = copyOwnDataRecord(request);
    if (copy === null) return null;
    defineDataField(copy, "brokerBotId", this.#brokerBotId);
    return copy;
  }

  // -------------------------------------------------------------------------
  // Executor: the only code path that calls the read port.
  // -------------------------------------------------------------------------

  async #execute(call: SanitizedToolCall, context: SanitizedToolContext): Promise<ToolRawOutput> {
    if (call.tool === CARRIER_TOOL_PROJECT_SUMMARY) {
      const parsed = parseProjectSummaryArgs(context.args);
      if (!parsed.ok) throw new Error("Invalid project.summary arguments.");
      return this.#readProjectSummary(parsed.value);
    }
    if (call.tool === CARRIER_TOOL_SYSTEM_HEALTH) {
      if (!parseSystemHealthArgs(context.args)) throw new Error("Invalid system.health arguments.");
      return this.#readSystemHealth();
    }
    // Only the two read entries above are executable in core; anything else
    // reaching here is a programming error and fails closed.
    throw new Error("Unregistered carrier read tool.");
  }

  #readProjectSummary(args: ProjectSummaryArgs): ToolRawOutput {
    const raw = readPortSuccess(this.#port.listProjects());
    if (raw === undefined) throw new Error("Project read failed.");
    const projects = normalizeProjectList(raw);
    const totalProjects = projects.length;

    let selected: readonly CarrierProjectRecord[];
    if (args.projectId !== undefined) {
      const matches = projects.filter((project) => project.projectId === args.projectId);
      if (matches.length === 0) throw new Error("Project not found.");
      selected = Object.freeze(matches);
    } else {
      const limit = args.limit ?? CARRIER_BRIDGE_LIMITS.projectSummaryDefaultLimit;
      selected = Object.freeze(projects.slice(0, limit));
    }
    if (selected.length === 0) throw new Error("No projects available.");

    const first = selected[0];
    if (first === undefined) throw new Error("No projects available.");
    // Provenance is a real returned projectId, never a caller-supplied or
    // synthesized label. (The filter above only matches real returned ids.)
    const sourceRef = first.projectId;
    const summary = clipText(
      `项目摘要：返回 ${selected.length} 个项目（共 ${totalProjects} 个）。`,
      CARRIER_BRIDGE_LIMITS.summaryChars,
    );
    return {
      sourceRef,
      summary,
      data: Object.freeze({
        count: selected.length,
        totalProjects,
        projects: selected,
      }),
    };
  }

  #readSystemHealth(): ToolRawOutput {
    const raw = readPortSuccess(this.#port.getHealth());
    if (raw === undefined) throw new Error("Health read failed.");
    const health = normalizeHealthRecord(raw);
    const summary = clipText(
      `系统健康：${health.status}，版本 ${clipText(health.edition, 64) || "未知"}。`,
      CARRIER_BRIDGE_LIMITS.summaryChars,
    );
    return {
      sourceRef: CARRIER_SOURCE_SYSTEM_HEALTH,
      summary,
      data: health,
    };
  }
}

/** Convenience factory mirroring the constructor. */
export function createCarrierBroker(options: CarrierBrokerOptions): CarrierBroker {
  return new CarrierBroker(options);
}

// ---------------------------------------------------------------------------
// Manifest construction
// ---------------------------------------------------------------------------

function buildBrokerManifest(
  confirmationTools: readonly CarrierConfirmationTool[] | undefined,
): readonly ToolManifestEntry[] {
  const manifest: ToolManifestEntry[] = [...READ_MANIFEST];
  if (confirmationTools === undefined) return Object.freeze(manifest);
  if (!Array.isArray(confirmationTools)) {
    throw new ToolCarrierError("INVALID_OPTIONS", "confirmationTools must be an array.");
  }
  const seen = new Set(manifest.map((entry) => entry.name));
  for (const item of confirmationTools) {
    if (!isPlainRecord(item)) {
      throw new ToolCarrierError("INVALID_OPTIONS", "confirmationTools entries must be plain objects.");
    }
    const name = readOwnDataField(item, "name");
    const kind = readOwnDataField(item, "kind");
    const allowedScopes = readOwnDataField(item, "allowedScopes");
    if (typeof name !== "string" || name.length === 0 || name.length > MAX_ID_CHARS || seen.has(name)) {
      throw new ToolCarrierError("INVALID_OPTIONS", "Confirmation tool name is invalid or already registered.");
    }
    if (typeof kind !== "string" || !WRITE_TOOL_KINDS.includes(kind as CarrierWriteToolKind)) {
      throw new ToolCarrierError(
        "INVALID_OPTIONS",
        "confirmationTools only accept write/approval/publish/control kinds (never read).",
      );
    }
    if (!Array.isArray(allowedScopes) || allowedScopes.some((scope) => typeof scope !== "string")) {
      throw new ToolCarrierError("INVALID_OPTIONS", "confirmationTools allowedScopes must be a string array.");
    }
    seen.add(name);
    manifest.push(Object.freeze({
      name,
      kind: kind as CarrierWriteToolKind,
      readOnly: false,
      allowedScopes: Object.freeze([...(allowedScopes as readonly string[])]),
      resultFields: Object.freeze([] as string[]),
      maxResultChars: 128,
      maxSummaryChars: 32,
      maxResultItems: 1,
    }));
  }
  return Object.freeze(manifest);
}

// ---------------------------------------------------------------------------
// Argument policy (strict whitelist; bridge-owned, not model-authored)
// ---------------------------------------------------------------------------

function parseProjectSummaryArgs(rawArgs: unknown): ArgsParseResult {
  const record = readOwnEnumerableDataRecord(rawArgs);
  if (record === null) return { ok: false };
  const keys = Object.keys(record);
  if (keys.length > 2) return { ok: false };
  let limit: number | undefined;
  let projectId: string | undefined;
  for (const key of keys) {
    if (key === "limit") {
      const value = record[key];
      if (
        typeof value !== "number"
        || !Number.isSafeInteger(value)
        || value < 1
        || value > CARRIER_BRIDGE_LIMITS.projectSummaryMaxLimit
      ) {
        return { ok: false };
      }
      limit = value;
    } else if (key === "projectId") {
      const value = record[key];
      if (typeof value !== "string" || !PROJECT_ID_PATTERN.test(value)) return { ok: false };
      projectId = value;
    } else {
      return { ok: false }; // unknown argument: reject, never silently ignore
    }
  }
  if (limit !== undefined && projectId !== undefined) return { ok: false };
  return { ok: true, value: { ...(limit !== undefined ? { limit } : {}), ...(projectId !== undefined ? { projectId } : {}) } };
}

function parseSystemHealthArgs(rawArgs: unknown): boolean {
  const record = readOwnEnumerableDataRecord(rawArgs);
  return record !== null && Object.keys(record).length === 0;
}

/** Descriptor-safe plain record snapshot; `undefined` means "no arguments". */
function readOwnEnumerableDataRecord(rawArgs: unknown): Record<string, unknown> | null {
  if (rawArgs === undefined) return {};
  const record = copyOwnDataRecord(rawArgs);
  return record;
}

// ---------------------------------------------------------------------------
// Port-result validation & field projection (defence in depth)
// ---------------------------------------------------------------------------

function readPortSuccess(value: unknown): unknown {
  if (!isPlainRecord(value)) return undefined;
  try {
    const ok = Object.getOwnPropertyDescriptor(value, "ok");
    if (!ok || !("value" in ok) || ok.value !== true) return undefined;
    const data = Object.getOwnPropertyDescriptor(value, "data");
    if (!data || !("value" in data)) return undefined;
    return data.value;
  } catch {
    return undefined;
  }
}

function normalizeProjectList(raw: unknown): readonly CarrierProjectRecord[] {
  if (!Array.isArray(raw)) throw new Error("Project list must be an array.");
  const projects: CarrierProjectRecord[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < raw.length; index += 1) {
    let item: unknown;
    try {
      const desc = Object.getOwnPropertyDescriptor(raw, String(index));
      if (!desc || !("value" in desc) || !desc.enumerable) throw new Error("Sparse project list.");
      item = desc.value;
    } catch {
      throw new Error("Project list is unreadable.");
    }
    const project = normalizeProjectRecord(item);
    if (seen.has(project.projectId)) throw new Error("Duplicate projectId in port data.");
    seen.add(project.projectId);
    projects.push(project);
  }
  return Object.freeze(projects);
}

function normalizeProjectRecord(raw: unknown): CarrierProjectRecord {
  if (!isPlainRecord(raw)) throw new Error("Project record must be a plain object.");
  const projectId = requireOwnDataField(raw, "projectId");
  const title = requireOwnDataField(raw, "title");
  const status = requireOwnDataField(raw, "status");
  const progressRaw = requireOwnDataField(raw, "progress");
  const updatedAt = requireOwnDataField(raw, "updatedAt");
  if (typeof projectId !== "string" || !PROJECT_ID_PATTERN.test(projectId)) {
    throw new Error("Project record has an invalid projectId.");
  }
  if (typeof title !== "string") throw new Error("Project record has an invalid title.");
  if (typeof status !== "string" || !PROJECT_STATUSES.includes(status as CarrierProjectStatus)) {
    throw new Error("Project record has an invalid status.");
  }
  if (typeof updatedAt !== "string") throw new Error("Project record has an invalid updatedAt.");
  return Object.freeze({
    projectId,
    title,
    status: status as CarrierProjectStatus,
    progress: normalizeProgress(progressRaw),
    updatedAt,
  });
}

function normalizeProgress(raw: unknown): CarrierProjectProgress {
  if (!isPlainRecord(raw)) throw new Error("Project progress must be a plain object.");
  const state = requireOwnDataField(raw, "state");
  const label = requireOwnDataField(raw, "label");
  const fraction = requireOwnDataField(raw, "fraction");
  const totalLeaves = requireOwnDataField(raw, "totalLeaves");
  const doneLeaves = requireOwnDataField(raw, "doneLeaves");
  const activeLeaves = requireOwnDataField(raw, "activeLeaves");
  const blockedLeaves = requireOwnDataField(raw, "blockedLeaves");
  if (typeof state !== "string" || !PROGRESS_STATES.includes(state as CarrierProgressState)) {
    throw new Error("Project progress has an invalid state.");
  }
  if (typeof label !== "string") throw new Error("Project progress has an invalid label.");
  if (fraction !== null && (typeof fraction !== "number" || !Number.isFinite(fraction) || fraction < 0 || fraction > 1)) {
    throw new Error("Project progress has an invalid fraction.");
  }
  for (const count of [totalLeaves, doneLeaves, activeLeaves, blockedLeaves]) {
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
      throw new Error("Project progress has an invalid leaf count.");
    }
  }
  return Object.freeze({
    state: state as CarrierProgressState,
    label,
    fraction: fraction as number | null,
    totalLeaves: totalLeaves as number,
    doneLeaves: doneLeaves as number,
    activeLeaves: activeLeaves as number,
    blockedLeaves: blockedLeaves as number,
  });
}

function normalizeHealthRecord(raw: unknown): CarrierHealthRecord {
  if (!isPlainRecord(raw)) throw new Error("Health record must be a plain object.");
  const status = requireOwnDataField(raw, "status");
  const healthy = requireOwnDataField(raw, "healthy");
  const edition = requireOwnDataField(raw, "edition");
  if (typeof healthy !== "boolean") throw new Error("Health record has an invalid healthy flag.");
  if (status !== "ok" && status !== "degraded") throw new Error("Health record has an invalid status.");
  if ((status === "ok") !== healthy) throw new Error("Health record status and healthy disagree.");
  if (typeof edition !== "string") throw new Error("Health record has an invalid edition.");
  return Object.freeze({ status, healthy, edition });
}

function requireOwnDataField(record: Record<string, unknown>, key: string): unknown {
  let desc: PropertyDescriptor | undefined;
  try {
    desc = Object.getOwnPropertyDescriptor(record, key);
  } catch {
    throw new Error("Port data field is unreadable.");
  }
  if (!desc || !("value" in desc) || !desc.enumerable) {
    throw new Error("Port data field is not a plain data field.");
  }
  return desc.value;
}

// ---------------------------------------------------------------------------
// Safe plain-data helpers (never invoke getters)
// ---------------------------------------------------------------------------

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function isBoundedText(value: unknown, maxChars: number): value is string {
  return (
    typeof value === "string"
    && value.length >= 1
    && value.length <= maxChars
    && value.trim().length > 0
    && !/[\u0000-\u001f\u007f]/.test(value)
  );
}

function readOwnDataField(value: unknown, key: string): unknown {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return undefined;
  try {
    const desc = Object.getOwnPropertyDescriptor(value as object, key);
    if (!desc || !("value" in desc) || !desc.enumerable) return undefined;
    return desc.value;
  } catch {
    return undefined;
  }
}

/** Copies own enumerable data fields only; returns null for accessors/symbols. */
function copyOwnDataRecord(value: unknown): Record<string, unknown> | null {
  if (!isPlainRecord(value)) return null;
  try {
    const keys = Reflect.ownKeys(value);
    const out: Record<string, unknown> = {};
    for (const key of keys) {
      if (typeof key !== "string") return null;
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc || !("value" in desc) || !desc.enumerable) return null;
      defineDataField(out, key, desc.value);
    }
    return out;
  } catch {
    return null;
  }
}

function defineDataField(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/**
 * Builds a structurally valid call that core will reject for its arguments:
 * the marker value is a function, which core's plain-JSON argument validator
 * refuses with INVALID_ARGUMENTS before any token is consumed or executor
 * runs. This is how a bridge-schema rejection (extra/unknown keys) reaches
 * core's append-only audit with the real actor and onBehalfOf.
 */
function withRejectedArguments(call: unknown): Record<string, unknown> | null {
  const copy = copyOwnDataRecord(call);
  if (copy === null) return null;
  const marker: Record<string, unknown> = {};
  defineDataField(marker, "bridge_rejected_arguments", () => undefined);
  defineDataField(copy, "arguments", marker);
  return copy;
}

function withUnissuedToken(prepared: Record<string, unknown>): ToolCall {
  const probe: Record<string, unknown> = {};
  for (const key of Object.keys(prepared)) {
    defineDataField(probe, key, prepared[key]);
  }
  defineDataField(probe, "oneTimeToken", UNISSUED_TOKEN_PLACEHOLDER);
  defineDataField(probe, "expiresAt", 0);
  return probe as unknown as ToolCall;
}

function clipText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return "…".slice(0, Math.max(0, maxChars));
  return `${text.slice(0, maxChars - 1)}…`;
}

function sanitizePortErrorCode(code: unknown, fallback: string): string {
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : fallback;
}

function defaultTokenFactory(): string {
  return `tc-${randomBytes(24).toString("base64url")}`;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const key of Reflect.ownKeys(value as object)) {
      const desc = Object.getOwnPropertyDescriptor(value as object, key);
      if (desc && "value" in desc) deepFreeze(desc.value);
    }
    Object.freeze(value);
  }
  return value;
}
