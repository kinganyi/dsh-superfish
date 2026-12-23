/**
 * P3 read-only tool carrier — formal host-side owner-only provisioning entry.
 *
 * Until now `CarrierAdminService` existed only as an in-process service with no route or UI
 * (Gate0 removed the old `/v1/carrier/*` HTTP surface). This module is the one sanctioned
 * owner path that can actually create the single read-only tool carrier in the production
 * control store, without opening any generic admin surface:
 *
 *  - PREVIEW: a pure read of `CarrierAdminService.status()` (no writes, no timers).
 *  - CONFIRM: requires an exact `{ confirm: true }` body; a missing/false/unknown field is
 *    rejected before any write (zero side effects). On success it calls only the existing
 *    `CarrierAdminService.provision()` (the official `engine.createBot` path: kind
 *    `tool_carrier`, org-scoped, never flagship, no persona/when/expected/avoid/prompt, no
 *    memory) and `CarrierAdminService.grant()` for the fixed read-only preset:
 *      `system.health` -> `system:read`
 *      `project.summary` -> `project:read`
 *  - Idempotent: if the single carrier already exists, confirm never creates a second one;
 *    it only ensures the preset grant exists (a repeat call writes nothing).
 *  - AUDIT: a state-changing confirm appends one `sf_audit` row (`action=tool_carrier.provision`)
 *    in addition to the engine's own `bot.create` audit from `createBot`. No token/raw text.
 *  - CONFIGURABLE GRAY GATE: `tool-carrier-provision.json` in the host dataDir may set
 *    `{ "gray": { "enabled": true, "observationStartedAt": "<ISO>" } }` to make the L3
 *    `evaluateGrayGate()` verdict a precondition of confirm. The default is `enabled:false`
 *    because the 72 h / 50-success gate cannot be "ready" at first creation. `grantTtlMs`
 *    (1..7 days; default 24 h) is configurable too. Invalid config fails closed.
 *
 * Owner authentication is the route's job (`requireOwner()`); this module assumes the
 * caller is the authenticated owner and re-validates every input as defence in depth.
 * No new DB table/migration, no network, no model call.
 */
import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { errResult, okResult, type DomainResult } from "../domain/types.ts";
import type { SqliteStorage } from "../storage/sqlite-storage.ts";
import type { ToolCarrierAuditRecord } from "../storage/tool-carrier-store.ts";
import {
  CARRIER_SCOPE_PROJECT_READ,
  CARRIER_SCOPE_SYSTEM_READ,
  CARRIER_TOOL_PROJECT_SUMMARY,
  CARRIER_TOOL_SYSTEM_HEALTH,
} from "./tool-carrier-bridge.ts";
import {
  CARRIER_ADMIN_DEFAULT_EXPIRES_IN_MS,
  CarrierAdminError,
  type CarrierAdminService,
  type CarrierAdminStatusResult,
} from "./carrier-admin.ts";
import {
  evaluateGrayGate,
  latestGrantRevisions,
  P3_REAL_CARRIER_TOOL_SCOPES,
  toGrayGateAuditRow,
  type GrayGateState,
} from "./tool-carrier-rollout.ts";
import { CARRIER_RUNTIME_LIMITS } from "./tool-carrier-runtime.ts";

// ---------------------------------------------------------------------------
// Fixed read-only preset (the only tools this entry can ever grant)
// ---------------------------------------------------------------------------

export const TOOL_CARRIER_PROVISION_PRESET: {
  readonly tools: readonly string[];
  readonly scopes: readonly string[];
} = Object.freeze({
  tools: Object.freeze([CARRIER_TOOL_SYSTEM_HEALTH, CARRIER_TOOL_PROJECT_SUMMARY] as string[]),
  scopes: Object.freeze([CARRIER_SCOPE_SYSTEM_READ, CARRIER_SCOPE_PROJECT_READ] as string[]),
});

export const TOOL_CARRIER_PROVISION_DEFAULT_GRANT_TTL_MS = CARRIER_ADMIN_DEFAULT_EXPIRES_IN_MS;
export const TOOL_CARRIER_PROVISION_CONFIG_FILENAME = "tool-carrier-provision.json";
export const TOOL_CARRIER_PROVISION_CONFIG_MAX_BYTES = 64 * 1024;

/** Fixed, content-free message for every provisioning error code. */
export const TOOL_CARRIER_PROVISION_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  TOOL_CARRIER_PROVISION_INVALID: "工具载体开通请求无效。",
  TOOL_CARRIER_PROVISION_CONFIRM_REQUIRED: "开通只读工具载体需要显式确认（confirm:true）。",
  TOOL_CARRIER_PROVISION_UNAVAILABLE: "工具载体开通服务暂不可用。",
  TOOL_CARRIER_PROVISION_CONFIG_INVALID: "工具载体开通配置无效，已拒绝开通。",
  TOOL_CARRIER_PROVISION_GRAY_GATE_BLOCKED: "灰度门未通过，暂不能开通工具载体。",
  TOOL_CARRIER_PROVISION_CONFLICT: "工具载体状态冲突，请人工检查后再试。",
  TOOL_CARRIER_PROVISION_FAILED: "工具载体开通未完成，请稍后重试。",
});

export function toolCarrierProvisionMessage(code: string): string {
  return TOOL_CARRIER_PROVISION_MESSAGES[code] ?? "工具载体开通操作未完成，请稍后重试。";
}

/** Safe HTTP status mapping for the owner-only provisioning route. */
export function toolCarrierProvisionErrorStatus(code: string): number {
  switch (code) {
    case "TOOL_CARRIER_PROVISION_INVALID":
    case "TOOL_CARRIER_PROVISION_CONFIRM_REQUIRED":
      return 400;
    case "TOOL_CARRIER_PROVISION_CONFIG_INVALID":
    case "TOOL_CARRIER_PROVISION_GRAY_GATE_BLOCKED":
    case "TOOL_CARRIER_PROVISION_CONFLICT":
      return 409;
    case "TOOL_CARRIER_PROVISION_UNAVAILABLE":
      return 503;
    default:
      return 500;
  }
}

// ---------------------------------------------------------------------------
// Config: tool-carrier-provision.json (dataDir-local, fail-closed on invalid)
// ---------------------------------------------------------------------------

export interface ToolCarrierProvisionGrayConfig {
  readonly enabled: boolean;
  /** Epoch ms of the operator-started L3 observation window; null when not configured. */
  readonly observationStartedAt: number | null;
}

export interface ToolCarrierProvisionConfig {
  readonly gray: ToolCarrierProvisionGrayConfig;
  readonly grantTtlMs: number;
}

export type ToolCarrierProvisionConfigLoad =
  | { readonly ok: true; readonly config: ToolCarrierProvisionConfig }
  | { readonly ok: false; readonly code: "TOOL_CARRIER_PROVISION_CONFIG_INVALID" };

export const TOOL_CARRIER_PROVISION_DEFAULT_CONFIG: ToolCarrierProvisionConfig = Object.freeze({
  gray: Object.freeze({ enabled: false, observationStartedAt: null }),
  grantTtlMs: TOOL_CARRIER_PROVISION_DEFAULT_GRANT_TTL_MS,
});

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  try {
    const proto: unknown = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function invalidConfig(): ToolCarrierProvisionConfigLoad {
  return Object.freeze({ ok: false as const, code: "TOOL_CARRIER_PROVISION_CONFIG_INVALID" as const });
}

/** Parse a `tool-carrier-provision.json` document (also used directly by tests). */
export function parseToolCarrierProvisionConfigText(text: string): ToolCarrierProvisionConfigLoad {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return invalidConfig();
  }
  if (!isPlainRecord(parsed)) return invalidConfig();
  for (const key of Object.keys(parsed)) {
    if (key !== "gray" && key !== "grantTtlMs") return invalidConfig();
  }

  let enabled = false;
  let observationStartedAt: number | null = null;
  if (parsed.gray !== undefined) {
    if (!isPlainRecord(parsed.gray)) return invalidConfig();
    for (const key of Object.keys(parsed.gray)) {
      if (key !== "enabled" && key !== "observationStartedAt") return invalidConfig();
    }
    if (parsed.gray.enabled !== undefined) {
      if (typeof parsed.gray.enabled !== "boolean") return invalidConfig();
      enabled = parsed.gray.enabled;
    }
    if (parsed.gray.observationStartedAt !== undefined) {
      if (typeof parsed.gray.observationStartedAt !== "string") return invalidConfig();
      const ms = Date.parse(parsed.gray.observationStartedAt);
      if (!Number.isFinite(ms) || ms <= 0) return invalidConfig();
      observationStartedAt = ms;
    }
    if (enabled && observationStartedAt === null) return invalidConfig();
  }

  let grantTtlMs = TOOL_CARRIER_PROVISION_DEFAULT_GRANT_TTL_MS;
  if (parsed.grantTtlMs !== undefined) {
    if (
      typeof parsed.grantTtlMs !== "number"
      || !Number.isSafeInteger(parsed.grantTtlMs)
      || parsed.grantTtlMs < 1
      || parsed.grantTtlMs > CARRIER_RUNTIME_LIMITS.maxGrantExpiresInMs
    ) return invalidConfig();
    grantTtlMs = parsed.grantTtlMs;
  }

  return Object.freeze({
    ok: true as const,
    config: Object.freeze({
      gray: Object.freeze({ enabled, observationStartedAt }),
      grantTtlMs,
    }),
  });
}

/** Read the optional dataDir-local config. Missing file = the safe default (gate off). */
export function loadToolCarrierProvisionConfig(stateDirectory: string): ToolCarrierProvisionConfigLoad {
  const path = join(stateDirectory, TOOL_CARRIER_PROVISION_CONFIG_FILENAME);
  let text: string;
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > TOOL_CARRIER_PROVISION_CONFIG_MAX_BYTES) return invalidConfig();
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
      return Object.freeze({ ok: true as const, config: TOOL_CARRIER_PROVISION_DEFAULT_CONFIG });
    }
    return invalidConfig();
  }
  return parseToolCarrierProvisionConfigText(text);
}

// ---------------------------------------------------------------------------
// Strict confirm body (exactly { confirm: true })
// ---------------------------------------------------------------------------

export type ToolCarrierProvisionConfirmParse =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: "TOOL_CARRIER_PROVISION_CONFIRM_REQUIRED" | "TOOL_CARRIER_PROVISION_INVALID";
    };

/**
 * The confirm body must be exactly one field: `confirm` with the literal boolean true.
 * Missing/false confirm is CONFIRM_REQUIRED; any other key or type is INVALID.
 * Pure: no side effects and is checked before any service call or write.
 */
export function parseToolCarrierProvisionConfirm(value: unknown): ToolCarrierProvisionConfirmParse {
  if (!isPlainRecord(value)) return { ok: false, code: "TOOL_CARRIER_PROVISION_INVALID" };
  const keys = Object.keys(value);
  if (keys.some((key) => key !== "confirm")) return { ok: false, code: "TOOL_CARRIER_PROVISION_INVALID" };
  if (!Object.hasOwn(value, "confirm")) return { ok: false, code: "TOOL_CARRIER_PROVISION_CONFIRM_REQUIRED" };
  if (value.confirm !== true) return { ok: false, code: "TOOL_CARRIER_PROVISION_CONFIRM_REQUIRED" };
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

export type ToolCarrierProvisionGrayState = "disabled" | GrayGateState;

export interface ToolCarrierProvisionGrayView {
  readonly enabled: boolean;
  readonly state: ToolCarrierProvisionGrayState;
  readonly reasons: readonly string[];
}

export interface ToolCarrierProvisionPreview {
  readonly state: "absent" | "provisioned";
  readonly canProvision: boolean;
  readonly reason: string | null;
  readonly carrier: CarrierAdminStatusResult["carrier"];
  readonly preset: typeof TOOL_CARRIER_PROVISION_PRESET;
  readonly presetGrantActive: boolean;
  readonly gray: ToolCarrierProvisionGrayView;
  readonly configError: string | null;
  /** The only accepted next request shape. */
  readonly confirm: { readonly field: "confirm"; readonly value: true };
}

export interface ToolCarrierProvisionGrantSummary {
  readonly grantId: string;
  readonly version: number;
  readonly expiresAt: number;
  readonly tools: readonly string[];
  readonly scopes: readonly string[];
}

export interface ToolCarrierProvisionConfirmData {
  /** True only when this call created the carrier BOT. */
  readonly created: boolean;
  /** True only when this call inserted the preset grant. */
  readonly granted: boolean;
  /** True when the carrier already existed before this call (idempotent repeat). */
  readonly alreadyProvisioned: boolean;
  readonly carrier: NonNullable<CarrierAdminStatusResult["carrier"]>;
  readonly grant: ToolCarrierProvisionGrantSummary | null;
  readonly preset: typeof TOOL_CARRIER_PROVISION_PRESET;
  readonly auditId: string | null;
}

type CarrierGrantView = CarrierAdminStatusResult["grants"][number];

function hasActivePresetGrant(grants: readonly CarrierGrantView[], now: number): boolean {
  for (const row of latestGrantRevisions(grants)) {
    if (row.revokedAt !== null || row.expiresAt <= now) continue;
    let coversAll = true;
    for (const [tool, scope] of Object.entries(P3_REAL_CARRIER_TOOL_SCOPES)) {
      if (!row.tools.includes(tool) || !row.scopes.includes(scope)) {
        coversAll = false;
        break;
      }
    }
    if (coversAll) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export interface ToolCarrierProvisionServiceOptions {
  /** Existing trusted CarrierAdminService (only the three methods this entry needs). */
  readonly admin: Pick<CarrierAdminService, "status" | "provision" | "grant">;
  readonly now?: () => number;
  /** Result of loadToolCarrierProvisionConfig(dataDir); defaults to the gate-off default. */
  readonly config?: ToolCarrierProvisionConfigLoad;
  /** Generic append-only audit sink (SqliteStorage.appendAudit). */
  readonly audit?: Pick<SqliteStorage, "appendAudit">;
  /** Whole sf_tool_carrier_audit ledger from seq 1, used only when gray.enabled is true. */
  readonly readAudit?: () => readonly ToolCarrierAuditRecord[];
}

/**
 * Owner-only provisioning entry over the existing `CarrierAdminService`.
 * Construction is pure: no DB write, no timer, no model call.
 */
export class ToolCarrierProvisionService {
  readonly #admin: ToolCarrierProvisionServiceOptions["admin"];
  readonly #now: () => number;
  readonly #config: ToolCarrierProvisionConfigLoad;
  readonly #audit: Pick<SqliteStorage, "appendAudit"> | undefined;
  readonly #readAudit: (() => readonly ToolCarrierAuditRecord[]) | undefined;

  constructor(options: ToolCarrierProvisionServiceOptions) {
    this.#admin = options.admin;
    this.#now = options.now ?? (() => Date.now());
    this.#config = options.config
      ?? Object.freeze({ ok: true as const, config: TOOL_CARRIER_PROVISION_DEFAULT_CONFIG });
    this.#audit = options.audit;
    this.#readAudit = options.readAudit;
  }

  #grayView(): ToolCarrierProvisionGrayView {
    if (!this.#config.ok) {
      return Object.freeze({ enabled: true, state: "paused" as const, reasons: Object.freeze(["CONFIG_INVALID"]) });
    }
    if (!this.#config.config.gray.enabled) {
      return Object.freeze({ enabled: false, state: "disabled" as const, reasons: Object.freeze([]) });
    }
    const startedAt = this.#config.config.gray.observationStartedAt;
    if (startedAt === null) {
      return Object.freeze({ enabled: true, state: "paused" as const, reasons: Object.freeze(["OBSERVATION_NOT_STARTED"]) });
    }
    try {
      const rows = this.#readAudit?.() ?? [];
      const verdict = evaluateGrayGate({
        now: this.#now(),
        observationStartedAt: startedAt,
        audit: rows.map(toGrayGateAuditRow),
      });
      return Object.freeze({ enabled: true, state: verdict.state, reasons: verdict.reasons });
    } catch {
      return Object.freeze({ enabled: true, state: "paused" as const, reasons: Object.freeze(["GRAY_AUDIT_UNAVAILABLE"]) });
    }
  }

  /** Pure read-only preview: what would be created, whether it is still allowed, current state. */
  preview(): DomainResult<ToolCarrierProvisionPreview> {
    let status: CarrierAdminStatusResult;
    try {
      status = this.#admin.status();
    } catch {
      return errResult("TOOL_CARRIER_PROVISION_UNAVAILABLE", toolCarrierProvisionMessage("TOOL_CARRIER_PROVISION_UNAVAILABLE"));
    }
    const gray = this.#grayView();
    const carrier = status.carrier;
    const presetGrantActive = carrier !== null && hasActivePresetGrant(status.grants, this.#now());
    let reason: string | null = null;
    if (carrier !== null) reason = "ALREADY_PROVISIONED";
    else if (!this.#config.ok) reason = "CONFIG_INVALID";
    else if (gray.enabled && gray.state !== "ready") reason = "GRAY_GATE_BLOCKED";
    return okResult(Object.freeze({
      state: carrier === null ? "absent" as const : "provisioned" as const,
      canProvision: reason === null,
      reason,
      carrier,
      preset: TOOL_CARRIER_PROVISION_PRESET,
      presetGrantActive,
      gray,
      configError: this.#config.ok ? null : this.#config.code,
      confirm: Object.freeze({ field: "confirm" as const, value: true as const }),
    }));
  }

  #mapAdminError(error: unknown): DomainResult<never> {
    if (error instanceof CarrierAdminError) {
      if (error.code === "OWNER_UNAVAILABLE") {
        return errResult("TOOL_CARRIER_PROVISION_UNAVAILABLE", toolCarrierProvisionMessage("TOOL_CARRIER_PROVISION_UNAVAILABLE"));
      }
      if (
        error.code === "CARRIER_CONFLICT"
        || error.code === "CARRIER_RETIRED"
        || error.code === "CARRIER_CREATE_FAILED"
      ) {
        return errResult("TOOL_CARRIER_PROVISION_CONFLICT", toolCarrierProvisionMessage("TOOL_CARRIER_PROVISION_CONFLICT"));
      }
    }
    return errResult("TOOL_CARRIER_PROVISION_FAILED", toolCarrierProvisionMessage("TOOL_CARRIER_PROVISION_FAILED"));
  }

  #appendProvisionAudit(carrierBotId: string, actorId: string, outcome: string): string | null {
    if (this.#audit === undefined) return null;
    try {
      const cleanActor = typeof actorId === "string" && actorId.trim().length > 0
        ? actorId.trim().slice(0, 64)
        : "owner";
      const res = this.#audit.appendAudit({
        actorKind: "human",
        actorId: cleanActor,
        action: "tool_carrier.provision",
        targetKind: "tool_carrier",
        targetId: carrierBotId,
        decision: "allow",
        reason: outcome,
        traceId: `tool-carrier-provision:${randomUUID()}`,
        recordedBy: "host:tool-carrier-provision",
        onBehalfOf: null,
        delegationRef: "owner:tool-carrier-provision",
      });
      return res.auditId;
    } catch {
      return null;
    }
  }

  /**
   * Owner-confirmed one-time provisioning. The caller must already be the authenticated
   * owner. Input is strictly { confirm: true }; any other shape returns a fixed error and
   * performs zero writes. A valid confirm is idempotent: if the carrier already exists no
   * second carrier is created; only a missing preset grant is inserted.
   */
  confirm(input: unknown, actorId: string = "owner"): DomainResult<ToolCarrierProvisionConfirmData> {
    const parsed = parseToolCarrierProvisionConfirm(input);
    if (!parsed.ok) {
      return errResult(parsed.code, toolCarrierProvisionMessage(parsed.code));
    }
    if (!this.#config.ok) {
      return errResult("TOOL_CARRIER_PROVISION_CONFIG_INVALID", toolCarrierProvisionMessage("TOOL_CARRIER_PROVISION_CONFIG_INVALID"));
    }

    let before: CarrierAdminStatusResult;
    try {
      before = this.#admin.status();
    } catch {
      return errResult("TOOL_CARRIER_PROVISION_UNAVAILABLE", toolCarrierProvisionMessage("TOOL_CARRIER_PROVISION_UNAVAILABLE"));
    }
    const gray = this.#grayView();
    if (gray.enabled && gray.state !== "ready") {
      return errResult("TOOL_CARRIER_PROVISION_GRAY_GATE_BLOCKED", toolCarrierProvisionMessage("TOOL_CARRIER_PROVISION_GRAY_GATE_BLOCKED"));
    }

    const alreadyProvisioned = before.carrier !== null;
    let provisioned: ReturnType<ToolCarrierProvisionServiceOptions["admin"]["provision"]>;
    try {
      provisioned = this.#admin.provision();
    } catch (error) {
      return this.#mapAdminError(error);
    }

    let after: CarrierAdminStatusResult = before;
    try {
      after = this.#admin.status();
    } catch {
      // status() is normally reliable; fall back to the pre-call snapshot (still safe).
    }

    let granted = false;
    let grant: ToolCarrierProvisionGrantSummary | null = null;
    if (!hasActivePresetGrant(after.grants, this.#now())) {
      try {
        const g = this.#admin.grant({
          tools: [...TOOL_CARRIER_PROVISION_PRESET.tools],
          scopes: [...TOOL_CARRIER_PROVISION_PRESET.scopes],
          expiresInMs: this.#config.config.grantTtlMs,
        });
        granted = true;
        grant = Object.freeze({
          grantId: g.grant.grantId,
          version: g.grant.version,
          expiresAt: g.grant.expiresAt,
          tools: Object.freeze([...g.grant.tools]),
          scopes: Object.freeze([...g.grant.scopes]),
        });
      } catch (error) {
        return this.#mapAdminError(error);
      }
    }

    const created = provisioned.created;
    const changed = created || granted;
    const auditId = changed
      ? this.#appendProvisionAudit(provisioned.carrier.botId, actorId, created ? "owner_confirm_create" : "owner_confirm_grant")
      : null;
    return okResult(Object.freeze({
      created,
      granted,
      alreadyProvisioned,
      carrier: provisioned.carrier,
      grant,
      preset: TOOL_CARRIER_PROVISION_PRESET,
      auditId,
    }));
  }
}

export function createToolCarrierProvisionService(options: ToolCarrierProvisionServiceOptions): ToolCarrierProvisionService {
  return new ToolCarrierProvisionService(options);
}
