/**
 * ADR-4 / Wave-3 — Silent real-outcome sampling (`sf_function_outcome_samples`).
 *
 * Zero-interaction evidence capture: when a governed business transition settles (KR delivery
 * accepted / rejected, delegation completed) the system itself records the real outcome for the
 * BOT(s) tied to that transition. No prompt, no user score, no extra click, and never a change to
 * the business result: every failure is isolated to this sampler.
 *
 * Invariants:
 *  - Project-scoped: only BOTs that belong to the project's roster (`sf_project_memberships`,
 *    including inactive seats so a recently removed member is still attributed to its past work)
 *    are sampled. A BOT bound only to another project is never touched.
 *  - Published functions only: a sample is appended to the function's live revision; candidate
 *    drafts / retired / blocked functions are skipped (candidate trials stay owner/API-only).
 *  - Idempotent: the caller passes a deterministic `executionId` per settled business fact; the
 *    ledger's partial unique index `(revision_id, execution_id)` makes replay a no-op.
 *  - No free text: `note` is a fixed cause token from a closed enum. Delivery notes, URLs, paths,
 *    memory bodies and user messages never enter the ledger from this path.
 *  - Bounded: a per-call cap (`maxPerCall`, default 8) and a rolling 24h cap (`dailyCap`, default
 *    200) are read from the existing `sf_settings_kv` key `outcome_sampling` (no new UI / form):
 *      `{ "dailyCap": 200, "maxPerCall": 8, "enabled": true }`
 *    A cap of 0 (or `enabled: false`) turns the sampler off without failing any business path.
 */
import type { FunctionOutcomeSource, StoragePort } from "./storage-port.ts";

export const SILENT_OUTCOME_SETTING_KEY = "outcome_sampling";
export const SILENT_OUTCOME_ACTOR_ID = "plugin:outcome_sampler";
export const SILENT_OUTCOME_RECORDED_BY = "plugin:outcome_sampler";
export const SILENT_OUTCOME_DELEGATION_REF = "plugin:outcome_sampler:v1";
export const SILENT_OUTCOME_DAILY_WINDOW_MS = 24 * 60 * 60 * 1000;
export const SILENT_OUTCOME_DEFAULT_DAILY_CAP = 200;
export const SILENT_OUTCOME_DEFAULT_MAX_PER_CALL = 8;
export const SILENT_OUTCOME_HARD_DAILY_CAP = 100_000;
export const SILENT_OUTCOME_HARD_MAX_PER_CALL = 64;

export type SilentOutcomeCause = "kr_delivery_accepted" | "kr_delivery_rejected" | "delegation_done";

/** Closed set of coarse, non-sensitive cause tokens written to the ledger `note` column. */
export const SILENT_OUTCOME_CAUSE_NOTE: Readonly<Record<SilentOutcomeCause, string>> = {
  kr_delivery_accepted: "kr_delivery_accepted",
  kr_delivery_rejected: "kr_delivery_rejected",
  delegation_done: "delegation_done",
};

export interface SilentOutcomeAttribution {
  readonly actorKind: "plugin";
  readonly actorId: string;
  readonly onBehalfOf: null;
  readonly recordedBy: string;
  readonly delegationRef: string;
}

export interface SilentOutcomeRecordOptions {
  readonly actorKind: "plugin";
  readonly attribution: SilentOutcomeAttribution;
  readonly executionId: string;
  readonly source: FunctionOutcomeSource;
}

export type SilentOutcomeRecordFn = (
  functionId: string,
  success: boolean,
  note: string,
  actor: string,
  options: SilentOutcomeRecordOptions,
) => { readonly ok: boolean; readonly data?: { readonly deduplicated?: boolean } };

export type SilentOutcomeSampleDeps = Pick<
  StoragePort,
  | "listProjectMemberships"
  | "getBotDetail"
  | "getFunctionDetail"
  | "getSetting"
  | "countFunctionOutcomeSamplesByActorSince"
>;

export interface SilentOutcomeSampleRequest {
  readonly projectId: string;
  /** Candidate BOT ids tied to the settled fact; filtered against the project roster below. */
  readonly botIds: readonly string[];
  readonly success: boolean;
  readonly cause: SilentOutcomeCause;
  /** Deterministic per-settled-fact idempotency key (stable across retries/replays). */
  readonly executionId: string;
  /** Engine-bound recorder (normally `engine.recordFunctionOutcome`); errors are isolated. */
  readonly record: SilentOutcomeRecordFn;
  readonly now?: string;
  /** Optional per-call overrides (tests / explicit callers). Settings are the durable knob. */
  readonly maxPerCall?: number;
  readonly dailyCap?: number;
}

export interface SilentOutcomeSampleSummary {
  readonly recorded: number;
  readonly deduplicated: number;
  readonly skipped: number;
  readonly capped: number;
  readonly eligibleBots: readonly string[];
  readonly sampledFunctionIds: readonly string[];
}

function clampInt(raw: unknown, min: number, max: number, fallback: number): number {
  const n = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim().length > 0 ? Number(raw) : Number.NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

function readSamplingSetting(deps: SilentOutcomeSampleDeps): Record<string, unknown> | null {
  try {
    return deps.getSetting(SILENT_OUTCOME_SETTING_KEY);
  } catch {
    // A settings read fault falls back to the built-in bounded defaults rather than blocking.
    return null;
  }
}

/**
 * Best-effort bounded sampler. Throws only when the budget counter cannot be read (fail-closed on
 * the cost brake); callers must wrap this in try/catch so business paths never depend on it.
 * Individual record failures are isolated and reported via `skipped`.
 */
export function sampleSilentOutcomes(
  deps: SilentOutcomeSampleDeps,
  request: SilentOutcomeSampleRequest,
): SilentOutcomeSampleSummary {
  const summary = {
    recorded: 0,
    deduplicated: 0,
    skipped: 0,
    capped: 0,
    eligibleBots: [] as string[],
    sampledFunctionIds: [] as string[],
  };
  const projectId = typeof request.projectId === "string" ? request.projectId.trim() : "";
  const executionId = typeof request.executionId === "string" ? request.executionId.trim().slice(0, 180) : "";
  const causeNote = SILENT_OUTCOME_CAUSE_NOTE[request.cause];
  const botIds = [...new Set(
    (Array.isArray(request.botIds) ? request.botIds : [])
      .map((b) => (typeof b === "string" ? b.trim() : ""))
      .filter((b) => b.length > 0),
  )];
  if (!projectId || !executionId || !causeNote || botIds.length === 0 || typeof request.record !== "function") {
    return summary;
  }

  const setting = readSamplingSetting(deps);
  const disabled = setting?.enabled === false;
  const dailyCap = disabled
    ? 0
    : clampInt(
        request.dailyCap ?? setting?.dailyCap,
        0,
        SILENT_OUTCOME_HARD_DAILY_CAP,
        SILENT_OUTCOME_DEFAULT_DAILY_CAP,
      );
  const maxPerCall = clampInt(
    request.maxPerCall ?? setting?.maxPerCall,
    1,
    SILENT_OUTCOME_HARD_MAX_PER_CALL,
    SILENT_OUTCOME_DEFAULT_MAX_PER_CALL,
  );
  if (dailyCap <= 0) return summary;

  // Project-scoped eligibility: a BOT bound only to another project can never be sampled here.
  const memberships = deps.listProjectMemberships(projectId, { includeInactive: true });
  const memberBots = new Set<string>(memberships.map((m) => m.botId));
  const eligibleBots = botIds.filter((b) => memberBots.has(b));
  if (eligibleBots.length === 0) return summary;
  summary.eligibleBots.push(...eligibleBots);

  const nowMs = typeof request.now === "string" ? Date.parse(request.now) : Date.now();
  const effectiveNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const sinceIso = new Date(effectiveNowMs - SILENT_OUTCOME_DAILY_WINDOW_MS).toISOString();
  const usedRaw = Number(deps.countFunctionOutcomeSamplesByActorSince(SILENT_OUTCOME_ACTOR_ID, sinceIso));
  const used = Number.isFinite(usedRaw) && usedRaw > 0 ? Math.floor(usedRaw) : 0;
  let remaining = Math.max(0, dailyCap - used);
  let attempted = 0;

  for (const botId of eligibleBots) {
    let bot: ReturnType<SilentOutcomeSampleDeps["getBotDetail"]>;
    try {
      bot = deps.getBotDetail(botId);
    } catch {
      summary.skipped += 1;
      continue;
    }
    if (!bot) continue;
    const functionIds = [...new Set(bot.mountedFunctions.map((f) => f.functionId))].sort();
    for (const functionId of functionIds) {
      if (attempted >= maxPerCall || remaining <= 0) {
        summary.capped += 1;
        continue;
      }
      let fn: ReturnType<SilentOutcomeSampleDeps["getFunctionDetail"]>;
      try {
        fn = deps.getFunctionDetail(functionId);
      } catch {
        summary.skipped += 1;
        continue;
      }
      // Only the live, published revision is sampled from a governed transition.
      if (!fn || fn.status !== "published" || !fn.currentRevisionId) continue;
      attempted += 1;
      try {
        const res = request.record(functionId, request.success, causeNote, SILENT_OUTCOME_ACTOR_ID, {
          actorKind: "plugin",
          attribution: {
            actorKind: "plugin",
            actorId: SILENT_OUTCOME_ACTOR_ID,
            onBehalfOf: null,
            recordedBy: SILENT_OUTCOME_RECORDED_BY,
            delegationRef: SILENT_OUTCOME_DELEGATION_REF,
          },
          executionId,
          source: "api",
        });
        if (!res || res.ok !== true) {
          summary.skipped += 1;
          continue;
        }
        if (res.data?.deduplicated === true) {
          summary.deduplicated += 1;
          continue;
        }
        summary.recorded += 1;
        summary.sampledFunctionIds.push(functionId);
        remaining -= 1;
      } catch {
        summary.skipped += 1;
      }
    }
  }
  return summary;
}
