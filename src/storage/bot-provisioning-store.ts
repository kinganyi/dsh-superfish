/**
 * Sample 2 Backend — Quick-Create 3-field partner provisioning saga (durable ledger + steps).
 *
 * Ledger: `sf_bot_provision_sagas` keyed by `client_request_id` (PRIMARY KEY).
 * Steps (fixed order): create_profile -> bind_session -> join_roster.
 *
 * Idempotency contract:
 *  - repeat POST /bots/quick-create with the same clientRequestId returns the SAME saga state;
 *    it never creates a second BOT / session binding / roster membership;
 *  - a failed step is recorded in `steps_json` and a retry resumes from that step without
 *    redoing the already-done create_profile step.
 *
 * `failAtStep` is a sandbox/test-only constructor option (never accepted from HTTP bodies).
 */
import {
  initialQuickCreateSteps,
  normalizeQuickCreateSteps,
  quickCreateIds,
  resolveRuntimeSelection,
  withQuickCreateStepState,
  validateQuickCreateRequest,
  SAMPLE2_MAIN_STREAM_ID,
  SAMPLE2_MAIN_STREAM_NAME,
  type QuickCreateSagaResult,
  type QuickCreateSagaStatus,
  type QuickCreateStep,
  type QuickCreateStepKey,
} from "../domain/bot-provisioning.ts";
import { containsUnredactedCredential } from "../domain/redact.ts";
import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";
import {
  SAMPLE2_EXPLICIT_SOURCE_LABEL,
  listRuntimeOptions,
  readBotRuntimeByBotId,
} from "./placement-store.ts";
import { SeatProvisioningStore } from "./seat-provisioning-store.ts";

export type QuickCreateOutcome =
  | { readonly ok: true; readonly data: QuickCreateSagaResult }
  | { readonly ok: false; readonly code: string; readonly message: string };

export interface Sample2BotProvisioningOptions {
  readonly now?: () => string;
  /** Sandbox/test only: force the named step to fail once per call. */
  readonly failAtStep?: QuickCreateStepKey | null;
}

interface SagaRow {
  readonly clientRequestId: string;
  readonly projectKey: string;
  readonly name: string;
  readonly responsibility: string;
  readonly deviceId: string;
  readonly agentId: string;
  readonly model: string | null;
  readonly status: QuickCreateSagaStatus;
  readonly steps: QuickCreateStep[];
  readonly botId: string | null;
  readonly sessionUid: string | null;
  readonly membershipId: string | null;
  readonly error: string | null;
  readonly attemptCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

function mapSagaRow(row: Record<string, unknown>): SagaRow {
  let parsedSteps: unknown = [];
  try {
    parsedSteps = JSON.parse(String(row.steps_json ?? "[]"));
  } catch {
    parsedSteps = [];
  }
  return {
    clientRequestId: String(row.client_request_id),
    projectKey: String(row.project_key),
    name: String(row.name),
    responsibility: String(row.responsibility),
    deviceId: String(row.device_id),
    agentId: String(row.agent_id),
    model: row.model === null || row.model === undefined ? null : String(row.model),
    status: String(row.status) as QuickCreateSagaStatus,
    steps: normalizeQuickCreateSteps(parsedSteps),
    botId: row.bot_id === null || row.bot_id === undefined ? null : String(row.bot_id),
    sessionUid: row.session_uid === null || row.session_uid === undefined ? null : String(row.session_uid),
    membershipId: row.membership_id === null || row.membership_id === undefined ? null : String(row.membership_id),
    error: row.error === null || row.error === undefined ? null : String(row.error),
    attemptCount: Number(row.attempt_count ?? 0),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export class Sample2BotProvisioningService {
  private readonly db: SqlDatabase;
  private readonly now: () => string;
  private readonly failAtStep: QuickCreateStepKey | null;

  constructor(db: SqlDatabase, options?: Sample2BotProvisioningOptions) {
    this.db = db;
    this.now = options?.now ?? (() => new Date().toISOString());
    this.failAtStep = options?.failAtStep ?? null;
  }

  private readSaga(clientRequestId: string): SagaRow | null {
    const row = this.db.prepare(`SELECT * FROM sf_bot_provision_sagas WHERE client_request_id = ?`).get(clientRequestId);
    return row ? mapSagaRow(row) : null;
  }

  private saveSaga(row: SagaRow): void {
    this.db
      .prepare(
        `UPDATE sf_bot_provision_sagas
            SET status = ?, steps_json = ?, bot_id = ?, session_uid = ?, membership_id = ?, error = ?, attempt_count = ?, updated_at = ?
          WHERE client_request_id = ?`,
      )
      .run(
        row.status,
        JSON.stringify(row.steps),
        row.botId,
        row.sessionUid,
        row.membershipId,
        row.error,
        row.attemptCount,
        row.updatedAt,
        row.clientRequestId,
      );
  }

  private friendlyStepError(step: QuickCreateStep | undefined, raw: string): string {
    // Allow short Chinese business messages and the product terms they use, not
    // arbitrary exception text (SQL, file paths, stack traces or opaque values).
    const text = raw.trim();
    if (text.length <= 160 && /\p{Script=Han}/u.test(text)
        && /^(?:[\p{Script=Han} ，。！？、：；“”「」（）0-9]|Agent|BOT|AI|PM)+$/u.test(text)
        && !/\d{8}/.test(text) && !containsUnredactedCredential(text)) {
      return text;
    }
    return `「${step?.label ?? "建伙伴"}」这一步暂时没有完成，请再试一次`;
  }

  private toResult(row: SagaRow): QuickCreateSagaResult {
    const bot = row.botId ? readBotRuntimeByBotId(this.db, row.botId) : null;
    // Historical rows may predate write-time filtering. Polling must stay read-only.
    const error = row.error && this.friendlyStepError(row.steps.find((s) => s.state === "failed"), row.error);
    return {
      clientRequestId: row.clientRequestId,
      status: row.status,
      steps: row.steps,
      ...(bot ? { bot } : {}),
      ...(error ? { error } : {}),
    };
  }

  /** Poll the durable saga state (no writes). */
  status(clientRequestId: string): QuickCreateOutcome {
    const id = typeof clientRequestId === "string" ? clientRequestId.trim() : "";
    if (id.length === 0) {
      return { ok: false, code: "QUICK_CREATE_NOT_FOUND", message: "缺少请求编号" };
    }
    const row = this.readSaga(id);
    if (!row) return { ok: false, code: "QUICK_CREATE_NOT_FOUND", message: "没有找到这次建伙伴的记录" };
    return { ok: true, data: this.toResult(row) };
  }

  /**
   * POST /bots/quick-create entry. Synchronously runs (or resumes) the 3-step saga inside
   * one IMMEDIATE transaction. Never awaits inside the transaction (all steps are sync SQL).
   */
  create(raw: unknown): QuickCreateOutcome {
    const validated = validateQuickCreateRequest(raw);
    if (!validated.ok) return validated;
    const v = validated.value;

    const runtimeCheck = resolveRuntimeSelection(listRuntimeOptions(this.db), v.deviceId, v.agentId, v.model);
    if (!runtimeCheck.ok) return runtimeCheck;

    return inImmediateTx(this.db, () => {
      const existing = this.readSaga(v.clientRequestId);
      if (existing && existing.status === "succeeded") {
        return { ok: true as const, data: this.toResult(existing) };
      }

      let row: SagaRow;
      if (existing) {
        row = { ...existing, attemptCount: existing.attemptCount + 1, updatedAt: this.now() };
      } else {
        const ids = quickCreateIds(v.clientRequestId);
        const now = this.now();
        row = {
          clientRequestId: v.clientRequestId,
          projectKey: v.projectKey,
          name: v.name,
          responsibility: v.responsibility,
          deviceId: v.deviceId,
          agentId: v.agentId,
          model: v.model,
          status: "running",
          steps: initialQuickCreateSteps(),
          botId: ids.botId,
          sessionUid: ids.sessionUid,
          membershipId: ids.membershipId,
          error: null,
          attemptCount: 1,
          createdAt: now,
          updatedAt: now,
        };
        this.db
          .prepare(
            `INSERT INTO sf_bot_provision_sagas
               (client_request_id, project_key, name, responsibility, device_id, agent_id, model, status, steps_json,
                bot_id, session_uid, membership_id, error, attempt_count, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, NULL, 1, ?, ?)`,
          )
          .run(
            row.clientRequestId,
            row.projectKey,
            row.name,
            row.responsibility,
            row.deviceId,
            row.agentId,
            row.model,
            JSON.stringify(row.steps),
            row.botId,
            row.sessionUid,
            row.membershipId,
            row.createdAt,
            row.updatedAt,
          );
      }

      let steps: QuickCreateStep[] = row.steps.map((step) => ({ ...step }));
      for (const step of steps) {
        if (step.state === "done") continue;
        steps = withQuickCreateStepState(steps, step.key, "running");
        const outcome = this.failAtStep === step.key ? { ok: false, message: "" } : this.runStep(step.key, row);
        if (!outcome.ok) {
          steps = withQuickCreateStepState(steps, step.key, "failed");
          const error = this.friendlyStepError(step, outcome.message);
          row = { ...row, status: "failed", steps, error, updatedAt: this.now() };
          this.saveSaga(row);
          return { ok: true as const, data: this.toResult(row) };
        }
        steps = withQuickCreateStepState(steps, step.key, "done");
      }

      row = { ...row, status: "succeeded", steps, error: null, updatedAt: this.now() };
      this.saveSaga(row);
      return { ok: true as const, data: this.toResult(row) };
    });
  }

  private runStep(step: QuickCreateStepKey, row: SagaRow): { readonly ok: true } | { readonly ok: false; readonly code: string; readonly message: string } {
    try {
      if (step === "create_profile") return this.stepCreateProfile(row);
      if (step === "bind_session") return this.stepBindSession(row);
      return this.stepJoinRoster(row);
    } catch (err) {
      const message = err instanceof Error ? err.message : typeof err === "string" ? err : "";
      return { ok: false, code: "QUICK_CREATE_STEP_FAILED", message };
    }
  }

  private stepCreateProfile(row: SagaRow): { readonly ok: true } | { readonly ok: false; readonly code: string; readonly message: string } {
    const ids = quickCreateIds(row.clientRequestId);
    const duplicate = this.db
      .prepare(`SELECT bot_id FROM sf_bots WHERE name = ? AND scope_kind = 'project' AND scope_id = ? AND bot_id <> ?`)
      .get(row.name, row.projectKey, ids.botId) as { bot_id?: string } | undefined;
    if (duplicate) {
      return { ok: false, code: "BOT_NAME_CONFLICT", message: "这个项目里已经有同名伙伴，请换个名字" };
    }
    const selection = resolveRuntimeSelection(listRuntimeOptions(this.db), row.deviceId, row.agentId, row.model);
    if (!selection.ok) return selection;
    const now = this.now();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO sf_bots (bot_id, name, scope_kind, scope_id, status, created_by, created_at)
         VALUES (?, ?, 'project', ?, 'active', 'sample2-quick-create', ?)`,
      )
      .run(ids.botId, row.name, row.projectKey, now);
    this.db
      .prepare(
        `INSERT OR IGNORE INTO sf_s2_bot_runtime
           (bot_id, name, helmet_color, session_uid, device_id, device_label, agent_id, agent_label, model_label,
            status, current_task_text, runtime_source, runtime_source_label, location_hint, responsibility, context_role, sort_order)
         VALUES (?, ?, '#0EA5E9', ?, ?, ?, ?, ?, ?, 'idle', '', 'explicit', ?, ?, ?, 'peer', 90)`,
      )
      .run(
        ids.botId,
        row.name,
        ids.sessionUid,
        selection.value.deviceId,
        selection.value.deviceLabel,
        selection.value.agentId,
        selection.value.agentLabel,
        selection.value.modelLabel,
        SAMPLE2_EXPLICIT_SOURCE_LABEL,
        `${selection.value.deviceLabel} · ${selection.value.agentLabel}`,
        row.responsibility,
      );
    return { ok: true };
  }

  private stepBindSession(row: SagaRow): { readonly ok: true } | { readonly ok: false; readonly code: string; readonly message: string } {
    const ids = quickCreateIds(row.clientRequestId);
    const now = this.now();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO sf_sessions
           (session_uid, host, session_id, session_key, bot_id, project_id, stream_id, title, status, opened_at, last_seen_at)
         VALUES (?, 'superfish-managed', ?, ?, ?, ?, NULL, ?, 'active', ?, ?)`,
      )
      .run(ids.sessionUid, ids.sessionUid, ids.sessionUid, ids.botId, row.projectKey, `受管会话 · ${row.name}`, now, now);
    this.db
      .prepare(
        `INSERT OR IGNORE INTO sf_s2_session_streams
           (session_uid, project_key, project_name, stream_id, stream_name, session_title, session_role, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(ids.sessionUid, row.projectKey, "言纹 · 第 3 集", SAMPLE2_MAIN_STREAM_ID, SAMPLE2_MAIN_STREAM_NAME, `受管会话 · ${row.name}`, "伙伴", now);
    return { ok: true };
  }

  private stepJoinRoster(row: SagaRow): { readonly ok: true } | { readonly ok: false; readonly code: string; readonly message: string } {
    const ids = quickCreateIds(row.clientRequestId);
    const seats = new SeatProvisioningStore(this.db, { now: this.now });
    const allocated = seats.allocateWorkerSeat({
      projectId: row.projectKey,
      botId: ids.botId,
      sessionUid: ids.sessionUid,
      membershipId: ids.membershipId,
      responsibility: row.responsibility,
    });
    if (!allocated.ok) return allocated;
    return { ok: true };
  }
}
