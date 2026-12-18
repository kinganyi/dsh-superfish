/**
 * Core domain types, Result envelope, and Effects union for SuperFish v2.1.
 */

export type Effect =
  | { readonly kind: "invalidate_skills"; readonly reason: string }
  | { readonly kind: "schedule_ai_task"; readonly taskId: string; readonly taskKind: string }
  | { readonly kind: "refresh_panel"; readonly scope: "overview" | "projects" | "bots" | "memory" | "evolution" | "settings" | "stations" }
  | { readonly kind: "emit_notification"; readonly level: "info" | "warn"; readonly message: string }
  | { readonly kind: "dispatch_steering_message"; readonly roomId: string; readonly messageId: string; readonly projectId: string | null }
  | { readonly kind: "notify_ticket_escalated"; readonly ticketId: string; readonly projectId: string | null; readonly target: "pm" | "human" }
  /**
   * v2.7 B1 — a proposal just crossed into `ready_state = "ready"` (preflight passed and it is not
   * rate-limited). The host layer turns this into a real L1 action card when a live agent can receive
   * it, and otherwise degrades to a `sf_attention` (`kind: "ready"`) queue row. Deliberately a pure
   * declarative effect: the domain layer never touches `ctx.agents` / `ctx.actionCards`.
   */
  | {
      readonly kind: "notify_proposal_ready";
      readonly proposalId: string;
      readonly scopeId: string;
      readonly headline: string;
      readonly summary: string;
    };

export type DomainResult<T> =
  | { readonly ok: true; readonly data: T; readonly effects: readonly Effect[] }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
      readonly detail?: Readonly<Record<string, unknown>>;
      readonly effects: readonly Effect[];
    };

export function okResult<T>(data: T, effects: readonly Effect[] = []): DomainResult<T> {
  return { ok: true, data, effects };
}

export function errResult<T = never>(
  code: string,
  message: string,
  detail?: Readonly<Record<string, unknown>>,
): DomainResult<T> {
  return { ok: false, code, message, detail, effects: [] };
}

export interface DbMigrationHealth {
  readonly db: "control" | "memory" | "corpus";
  readonly ok: boolean;
  readonly version: number;
  readonly migrationsApplied: number;
  readonly journalMode: string;
  readonly foreignKeys: boolean;
  readonly detail: string;
}

export interface OverviewSummary {
  readonly schemaEdition: string;
  readonly dataDir: string;
  readonly flagshipBot: { readonly botId: string; readonly name: string } | null;
  readonly counts: {
    readonly projects: number;
    readonly streams: number;
    readonly docs: number;
    readonly bots: number;
    readonly functions: number;
    readonly functionSteps: number;
    readonly functionCases: number;
    readonly sessions: number;
    readonly activeSessions: number;
    readonly events: number;
    readonly audits: number;
    readonly memories: number;
    readonly vaultDocs: number;
    readonly vaultBrokenLinks: number;
    /** 可立即拍板：ready_state='ready' 且仍待决的 approvals + admissions。 */
    readonly readyDecisions: number;
    /** 已进入预检/排队/暂缓（ready_state='brewing'）且仍待决的 approvals + admissions。 */
    readonly brewingDecisions: number;
    /**
     * 真实待办总数：全部尚未决策的提案，不按 ready_state 截断。
     * = mem_admissions.status='proposed'（全部 ready_state）+ sf_approvals.status='pending'（全部 ready_state）。
     */
    readonly pendingDecisions: number;
    /** 累计已处理 = 已采纳 + 反例：审批通过或拒绝都会 +1，不随补齐窗口变化。 */
    readonly processedDecisions: number;
    /** 已采纳：mem_admissions.status IN ('admitted','published') + sf_approvals.status='approved'。 */
    readonly adoptedDecisions: number;
    /** 反例：mem_admissions.status='rejected' + sf_approvals.status='rejected'。 */
    readonly rejectedDecisions: number;
    readonly executors: number;
  };
}

export interface DoctorReport {
  readonly ok: boolean;
  readonly checkedAt: string;
  readonly databases: {
    readonly control: DbMigrationHealth;
    readonly memory: DbMigrationHealth;
    readonly corpus: DbMigrationHealth;
  };
  readonly hashCaliber: {
    readonly ok: boolean;
    readonly contentVectorOk: boolean;
    readonly bodyVectorOk: boolean;
  };
  readonly eventChain: {
    readonly ok: boolean;
    readonly total: number;
    readonly verified: number;
    readonly headSeq: number;
    readonly firstBrokenSeq: number | null;
    readonly reason: string | null;
  };
  readonly etlReceiptPresent: boolean;
  readonly notes: readonly string[];
}
