/**
 * Phase 0 v1 frozen contract — BOT Persona, Function Mounts & Per-BOT Skills (WP7).
 *
 * Sources:
 * - `0001_v21_control.sql` DDL CHECK closed sets: `sf_bots` (`scope_kind`, `status`), `sf_functions`
 *   (`level`, `status`), `sf_function_revisions` (`status`); `0021_v37_tool_carrier_bot.sql`
 *   `sf_bots.kind` CHECK (`'agent'`, `'tool_carrier'`).
 * - `01` §1.10 P0-10: mount writes require a `published` current revision else `FUNCTION_NOT_PUBLISHED`;
 *   `ctx.skills` filters by session-bound BOT -> active mounts ∩ published function & published current
 *   revision; `personaRef` / persona summary must enter real system prompt prefix segment.
 * - `p0-skill` cross-worktree read-only alignment (`m2-bots-functions-store.ts`, `bot-skill-filter.ts`,
 *   `skills-provider.ts`): `FUNCTION_NOT_PUBLISHED` & `FUNCTION_NOT_PUBLISHED_CODE`, `SkillMountRow`,
 *   `BotSkillAllowance` (`resolution` `'session'|'flagship_fallback'|'none'`), `DshSkillCandidate`
 *   shape, `VALID_SKILL_NAME_RE`, fail-closed public allowlist.
 * - `02` D3.2–D3.3: `quickCreateMemberBot` request/response contract, `sf_bot_provision_runs` status
 *   triad (`running|succeeded|partial_failed`), `avatar_spec_json` two shapes and avatar routes.
 *
 * Purity: zero runtime imports; types, `as const` sets and pure functions only.
 */

export const CONTRACT_BOTS_SCHEMA_VERSION = 1 as const;

export const FUNCTION_NOT_PUBLISHED = "FUNCTION_NOT_PUBLISHED" as const;
export const FUNCTION_NOT_PUBLISHED_CODE = FUNCTION_NOT_PUBLISHED;

export const BOT_SCOPE_KINDS = ["project", "org"] as const;
export type BotScopeKind = (typeof BOT_SCOPE_KINDS)[number];

export const BOT_STATUSES = ["active", "paused", "retired"] as const;
export type BotStatus = (typeof BOT_STATUSES)[number];

export const BOT_KINDS = ["agent", "tool_carrier"] as const;
export type BotKind = (typeof BOT_KINDS)[number];

export const FUNCTION_LEVELS = ["L1", "L2", "L3"] as const;
export type FunctionLevel = (typeof FUNCTION_LEVELS)[number];

export const FUNCTION_STATUSES = ["draft", "review", "published", "blocked", "deprecated", "retired"] as const;
export type FunctionStatus = (typeof FUNCTION_STATUSES)[number];

export const FUNCTION_REVISION_STATUSES = [
  "draft",
  "proposed",
  "admitted",
  "published",
  "superseded",
  "rolled_back",
  "rejected",
  "withdrawn",
] as const;
export type FunctionRevisionStatus = (typeof FUNCTION_REVISION_STATUSES)[number];

/** Project seat provisioning role closed set (`02` D3.2 `role: 'worker'|'leader'|'pm'`). */
export const BOT_PROVISION_ROLES = ["worker", "leader", "pm"] as const;
export type BotProvisionRole = (typeof BOT_PROVISION_ROLES)[number];

/** `sf_bot_provision_runs.status` closed set (`02` D3.2 (3) line 652). */
export const BOT_PROVISION_RUN_STATUSES = ["running", "succeeded", "partial_failed"] as const;
export type BotProvisionRunStatus = (typeof BOT_PROVISION_RUN_STATUSES)[number];

/** Resolution source closed set matching `bot-skill-filter.ts` `BotSkillResolution`. */
export const BOT_SKILL_RESOLUTIONS = ["session", "flagship_fallback", "none"] as const;
export type BotSkillResolution = (typeof BOT_SKILL_RESOLUTIONS)[number];

export const BOTS_API_PREFIX = "/bots" as const;
export const FUNCTIONS_API_PREFIX = "/functions" as const;

/** Skill slug validation regex (`skills-provider.ts` `VALID_SKILL_NAME_RE`, kebab-case). */
export const VALID_BOT_SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export type BotAvatarSpecDto =
  | {
      readonly kind: "diver_suit";
      /** 0..8 helmet palette index (`02` D3.3). */
      readonly suitIndex: number;
      readonly isCrown: boolean;
    }
  | {
      readonly kind: "image";
      readonly blobSha256: string;
      readonly mime: "image/webp" | "image/png";
      readonly width: number;
      readonly height: number;
    };

/** BOT persona & prompt payload that must be injected into the real system prompt prefix (`01` §1.10 item 3). */
export interface BotPersonaProfileDto {
  readonly botId: string;
  readonly name: string;
  readonly kind: BotKind;
  readonly status: BotStatus;
  readonly scopeKind: BotScopeKind;
  readonly scopeId: string;
  readonly personaRef: string | null;
  readonly personaBrief: string | null;
  readonly promptContent: string | null;
  readonly personaSummaryZh: string | null;
  readonly avatarSpec: BotAvatarSpecDto | null;
  readonly activeVersion: number;
  readonly isFlagship: boolean;
}

export interface BotFunctionMountDto {
  readonly functionId: string;
  readonly slug: string;
  readonly functionStatus: FunctionStatus | string;
  readonly currentRevisionId: string | null;
  readonly revisionStatus: FunctionRevisionStatus | string | null;
  /** True iff function status and current revision status are both `'published'` and mount is active. */
  readonly effectiveForSkills: boolean;
  readonly isLegacyUnpublishedMount: boolean;
  readonly unmountedAt: string | null;
}

/** DTO for creating a function mount — backend rejects non-published targets with `FUNCTION_NOT_PUBLISHED`. */
export interface MountFunctionToBotRequestDto {
  readonly botId: string;
  readonly functionId: string;
  readonly expectedRevisionId?: string;
}

export type MountFunctionToBotResultDto =
  | { readonly ok: true; readonly mount: BotFunctionMountDto }
  | { readonly ok: false; readonly code: string; readonly message: string };

export function isFunctionNotPublishedError(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { readonly code?: unknown }).code === FUNCTION_NOT_PUBLISHED
  );
}

export function isFunctionStatus(value: unknown): value is FunctionStatus {
  return typeof value === "string" && (FUNCTION_STATUSES as readonly string[]).includes(value);
}

export function isBotStatus(value: unknown): value is BotStatus {
  return typeof value === "string" && (BOT_STATUSES as readonly string[]).includes(value);
}

export function isBotProvisionRole(value: unknown): value is BotProvisionRole {
  return typeof value === "string" && (BOT_PROVISION_ROLES as readonly string[]).includes(value);
}

/** Mount row shape aligned with `SkillMountRow` in `bot-skill-filter.ts`. */
export interface BotSkillMountRowDto {
  readonly functionId: string;
  readonly slug: string;
  readonly functionStatus: string;
  readonly currentRevisionId: string | null;
  readonly revisionStatus: string | null;
  readonly revision: number;
}

/** True iff a mount row is exposable as a skill (`bot-skill-filter.ts` line 118 exact predicate). */
export function isBotSkillMountExposable(row: Pick<BotSkillMountRowDto, "functionStatus" | "revisionStatus">): boolean {
  return row.functionStatus === "published" && row.revisionStatus === "published";
}

/** Allowance DTO structurally matching `BotSkillAllowance` in `bot-skill-filter.ts`. */
export interface BotSkillAllowanceDto {
  readonly botId: string | null;
  readonly botName: string | null;
  readonly botStatus: string | null;
  readonly resolution: BotSkillResolution;
  readonly sessionMatched: boolean;
  readonly allowedFunctionIds: readonly string[];
  readonly allowedSlugs: readonly string[];
  readonly mounts: readonly BotSkillMountRowDto[];
  readonly mountVersion: string;
  readonly cacheKey: string;
}

export interface BotSkillInvocationDto {
  readonly modelInvocable: boolean;
  readonly userInvocable: boolean;
}

/** Structurally compatible with DSH `SkillCandidate` (declared locally, zero `@deepseek-ai/*` import). */
export interface BotExposedSkillCandidateDto {
  readonly name: string;
  readonly description: string;
  readonly whenToUse?: string;
  readonly invocation: BotSkillInvocationDto;
  readonly source: string;
  readonly provider: string;
  readonly rank: number;
  readonly locator?: unknown;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/**
 * One skill item exposed to a partner after per-BOT filtering.
 * Carries `botId` + `mountVersion` + `cacheKey` so any outer cache layer partitions by partner and
 * never serves partner A's list to partner B (`01` §1.10 item 2 and `bot-skill-filter.ts` header).
 */
export interface BotSkillExposureItemDto {
  readonly name: string;
  readonly description: string;
  readonly whenToUse?: string;
  readonly invocation: BotSkillInvocationDto;
  readonly functionId: string;
  readonly slug: string;
  readonly botId: string | null;
  readonly mountVersion: string;
  readonly cacheKey: string;
}

export function isValidBotSkillSlug(value: unknown): value is string {
  return typeof value === "string" && VALID_BOT_SKILL_NAME_RE.test(value);
}

/** Pure builder for a per-BOT cache partition key (`botId + mountVersion`). */
export function buildBotSkillCacheKey(botId: string | null, mountVersion: string): string {
  const safeBot = typeof botId === "string" && botId.trim().length > 0 ? botId.trim() : "none";
  return `bot-skills:${safeBot}:${mountVersion}`;
}

export function isBotAvatarSpec(value: unknown): value is BotAvatarSpecDto {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  if (v.kind === "diver_suit") {
    return typeof v.suitIndex === "number" && Number.isSafeInteger(v.suitIndex) && v.suitIndex >= 0 && v.suitIndex <= 8
      && typeof v.isCrown === "boolean";
  }
  if (v.kind === "image") {
    return (
      typeof v.blobSha256 === "string" &&
      /^[0-9a-f]{64}$/.test(v.blobSha256) &&
      (v.mime === "image/webp" || v.mime === "image/png") &&
      v.width === 256 &&
      v.height === 256
    );
  }
  return false;
}

export type BotModelRefDto = { readonly provider: string; readonly model: string; readonly reasoningEffort?: string };

/** `POST /projects/:key/agent-seats/provision` request body (`02` D3.2 (3) line 650 exact structure). */
export interface BotProvisionRequestDto {
  readonly clientRequestId: string;
  readonly bot: {
    readonly existingBotId?: string;
    readonly name: string;
    readonly personaBrief?: string;
    readonly avatarSpec?: BotAvatarSpecDto;
    readonly suitColor?: string;
  };
  readonly role: BotProvisionRole;
  readonly streamId?: string;
  readonly newStreamName?: string;
  readonly sessionTitle?: string;
  readonly existingSessionUid?: string;
  readonly bindSessionOptions?: { readonly allowRename?: boolean };
  readonly placement: {
    readonly nodeId?: string;
    readonly runtimeKind?: import("./contract-orchestration.ts").RuntimeKind;
    readonly providerName?: string;
    readonly agentPreset?: string;
    readonly model?: BotModelRefDto;
  };
  readonly startSession: boolean;
  readonly modelPolicy?: { readonly ref?: BotModelRefDto; readonly applyScope?: "session" };
}

export interface BotProvisionStepResultDto {
  readonly step: string;
  readonly status: "pending" | "succeeded" | "failed" | "skipped";
  readonly errorCode?: string;
  readonly outputIds?: Readonly<Record<string, string>>;
}

/** Response shape from `02` D3.2 (3) line 669. */
export interface BotProvisionResponseDto {
  readonly runId: string;
  readonly botId: string | null;
  readonly membershipId: string | null;
  readonly sessionUid: string | null;
  readonly ready: boolean;
  readonly steps: readonly BotProvisionStepResultDto[];
  readonly replacedMembershipId?: string;
  readonly retiredSessionUid?: string;
  readonly warnings: readonly string[];
}

/** Pure pre-check for QuickCreate Saga request (`clientRequestId` + leader stream rule + avatar validation). */
export function isBotProvisionRequest(value: unknown): value is BotProvisionRequestDto {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  if (typeof v.clientRequestId !== "string" || v.clientRequestId.trim().length === 0) return false;
  if (typeof v.bot !== "object" || v.bot === null) return false;
  const b = v.bot as Record<string, unknown>;
  if (b.existingBotId === undefined && (typeof b.name !== "string" || b.name.trim().length === 0)) return false;
  if (b.name !== undefined && typeof b.name !== "string") return false;
  if (b.avatarSpec !== undefined && !isBotAvatarSpec(b.avatarSpec)) return false;
  if (!isBotProvisionRole(v.role)) return false;
  if (typeof v.startSession !== "boolean") return false;
  if (typeof v.placement !== "object" || v.placement === null) return false;
  if (v.role === "leader") {
    const hasStreamId = typeof v.streamId === "string" && v.streamId.trim().length > 0;
    const hasNewStream = typeof v.newStreamName === "string" && v.newStreamName.trim().length > 0;
    if (!hasStreamId && !hasNewStream) return false;
  }
  if (typeof v.sessionTitle === "string") {
    // UTF-8 byte length <= 80 (TextEncoder is a standard global, zero node import).
    if (new TextEncoder().encode(v.sessionTitle).length > 80) return false;
  }
  return true;
}
