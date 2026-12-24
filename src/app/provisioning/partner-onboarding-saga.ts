import { randomUUID } from "node:crypto";
import { inImmediateTx, type SqlDatabase } from "../../storage/sqlite-engine.js";

// Every port must recover the same resource after a lost reply. In particular,
// membership uses sagaId as its stable request key, not the attempt number.
type PortResult<T> = T | Promise<T>;
export interface BotProfilePort {
  createProfile(input: {
    sagaId: string; idempotencyKey: string; name: string; responsibility: string;
  }): PortResult<{ botId: string; createdNew: boolean }>;
}
export interface SessionProvisionPort {
  ensureSession(input: {
    sagaId: string; idempotencyKey: string; botId: string; name: string; runtimeSpec: Record<string, unknown>;
  }): PortResult<{ sessionUid: string; createdNew: boolean }>;
}
export interface MembershipPort {
  ensureMembership(input: {
    sagaId: string; botId: string; sessionUid: string; projectKey: string; streamId?: string | null; role?: string | null;
  }): PortResult<{ membershipId: string; createdNew: boolean }>;
}

export interface ProvisioningAudit {
  actor: string;
  onBehalfOf: string;
  recordedBy: string;
  delegationRef: string;
}
export interface StartPartnerInput extends Omit<ProvisioningAudit, "recordedBy"> {
  recordedBy?: string;
  idempotencyKey: string;
  name: string;
  responsibility: string;
  runtimeSpec: Record<string, unknown>;
  projectKey: string;
  streamId?: string | null;
  role?: string | null;
  draftTextToRestore?: string;
}

const STEPS = ["profile", "session", "membership"] as const;
const OUTPUT = { profile: "bot_id", session: "session_uid", membership: "membership_id" } as const;
type Step = typeof STEPS[number];
type StepStatus = "pending" | "in_progress" | "succeeded" | "failed";
type SagaStatus = "running" | "needs_recovery" | "completed" | "cancelled";
type Row = {
  saga_id: string; idempotency_key: string; name: string; responsibility: string; runtime_spec_json: string;
  project_key: string; stream_id: string | null; role: string | null; draft_text_to_restore: string | null;
  status: SagaStatus; error_code: string | null; created_at: string; updated_at: string; completed_at: string | null;
  actor: string; on_behalf_of: string; recorded_by: string; delegation_ref: string;
} & Record<typeof OUTPUT[Step], string | null> & Record<`${Step}_step`, StepStatus>
  & Record<`${Step}_attempts`, number> & Record<`${Step}_created_new`, number | null>
  & Record<`${Step}_last_started_at`, string | null>;

export interface SagaView {
  sagaId: string; idempotencyKey: string; status: SagaStatus;
  name: string; responsibility: string; runtimeSpec: Record<string, unknown>;
  projectKey: string; streamId: string | null; role: string | null;
  draftTextToRestore: string | null;
  botId: string | null; sessionUid: string | null; membershipId: string | null;
  currentStep: Step | null; failedStep: Step | null; errorCode: string | null;
  createdAt: string; updatedAt: string; completedAt: string | null;
  steps: Array<{
    step: Step; status: StepStatus; attemptCount: number; lastStartedAt: string | null;
    outputId: string | null; createdNew: boolean | null;
  }>;
}

export class PartnerSagaNotFound extends Error {}
const nextStep = (row: Row) => STEPS.find(step => row[`${step}_step`] !== "succeeded");
const terminal = (row: Row) => row.status === "completed" || row.status === "cancelled";

function view(row: Row): SagaView {
  return {
    sagaId: row.saga_id, idempotencyKey: row.idempotency_key, status: row.status,
    name: row.name, responsibility: row.responsibility, runtimeSpec: JSON.parse(row.runtime_spec_json),
    projectKey: row.project_key, streamId: row.stream_id, role: row.role,
    draftTextToRestore: row.draft_text_to_restore,
    botId: row.bot_id, sessionUid: row.session_uid, membershipId: row.membership_id,
    currentStep: terminal(row) ? null : nextStep(row) ?? null,
    failedStep: STEPS.find(step => row[`${step}_step`] === "failed") ?? null,
    errorCode: row.error_code, createdAt: row.created_at, updatedAt: row.updated_at, completedAt: row.completed_at,
    steps: STEPS.map(step => ({
      step, status: row[`${step}_step`], attemptCount: row[`${step}_attempts`],
      lastStartedAt: row[`${step}_last_started_at`], outputId: row[OUTPUT[step]],
      createdNew: row[`${step}_created_new`] === null ? null : row[`${step}_created_new`] === 1,
    })),
  };
}

// The host is single-process. A second window must not treat a live await as a
// crashed attempt. On restart the set is empty; durable ownership is fenced by SQL.
const running = new Set<string>();
type Claim = { row: Row; step: Step; attempt: number };
type Receipt = { id: string; createdNew: boolean };

export class PartnerOnboardingSaga {
  constructor(
    private readonly db: SqlDatabase,
    private readonly ports: { profile: BotProfilePort; session: SessionProvisionPort; membership: MembershipPort },
    private readonly now: () => string = () => new Date().toISOString(),
  ) {}

  private find(column: "saga_id" | "idempotency_key", value: string): Row | undefined {
    return this.db.prepare(`SELECT * FROM sf_partner_onboarding_sagas WHERE ${column} = ?`).get(value) as Row | undefined;
  }

  private require(column: "saga_id" | "idempotency_key", value: string): Row {
    const row = this.find(column, value);
    if (!row) throw new PartnerSagaNotFound();
    return row;
  }

  getByIdempotencyKey(key: string): SagaView | null {
    const row = this.find("idempotency_key", key);
    return row ? view(row) : null;
  }

  private event(row: Row, step: Step | "saga", kind: string, time: string, audit?: ProvisioningAudit, detail = {}) {
    const data = {
      ...detail, onBehalfOf: audit?.onBehalfOf ?? row.on_behalf_of, recordedBy: audit?.recordedBy ?? row.recorded_by,
      delegationRef: audit?.delegationRef ?? row.delegation_ref,
    };
    this.db.prepare(`INSERT INTO sf_partner_saga_events (saga_id,step,event_kind,detail_json,actor,created_at)
      VALUES (?,?,?,?,?,?)`).run(row.saga_id, step, kind, JSON.stringify(data), audit?.actor ?? row.actor, time);
  }

  async start(input: StartPartnerInput): Promise<SagaView> {
    if (this.db.isTransaction) throw new Error("SAGA_REQUIRES_COMMITTED_STATE");
    const key = input.idempotencyKey;
    const recordedBy = input.recordedBy ?? "partner-onboarding-saga";
    const sagaId = `ps_${randomUUID()}`;
    const existing = inImmediateTx(this.db, () => {
      const old = this.find("idempotency_key", key);
      if (old) return old;
      if (![key, input.name, input.responsibility, input.projectKey, input.actor, input.onBehalfOf, recordedBy,
        input.delegationRef].every(v => typeof v === "string" && v.trim())) throw new Error("INVALID_PARTNER_INPUT");
      const time = this.now();
      this.db.prepare(`INSERT INTO sf_partner_onboarding_sagas
        (saga_id,idempotency_key,name,responsibility,runtime_spec_json,project_key,stream_id,role,status,
         draft_text_to_restore,actor,on_behalf_of,recorded_by,delegation_ref,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,'running',?,?,?,?,?,?,?)`).run(
        sagaId, key, input.name, input.responsibility, JSON.stringify(input.runtimeSpec), input.projectKey,
        input.streamId ?? null, input.role ?? null, input.draftTextToRestore ?? null,
        input.actor, input.onBehalfOf, recordedBy, input.delegationRef, time, time,
      );
      return undefined;
    });
    return existing ? view(existing) : this.runNextSteps(sagaId);
  }

  async resumeByIdempotencyKey(key: string, audit?: ProvisioningAudit): Promise<SagaView> {
    const row = this.require("idempotency_key", key);
    if (terminal(row) || running.has(row.saga_id)) return view(row);
    return this.run(row.saga_id, true, audit);
  }

  runNextSteps(sagaId: string): Promise<SagaView> {
    return this.run(sagaId, false);
  }

  private async run(sagaId: string, recover: boolean, audit?: ProvisioningAudit): Promise<SagaView> {
    if (this.db.isTransaction) throw new Error("SAGA_REQUIRES_COMMITTED_STATE");
    if (running.has(sagaId)) return view(this.require("saga_id", sagaId));
    running.add(sagaId);
    try {
      for (;;) {
        const claim = this.claim(sagaId, recover, audit);
        if (!claim) break;
        recover = false;
        let receipt: Receipt | null = null;
        try {
          const result = await this.invoke(claim);
          if (typeof result.id === "string" && result.id.trim() && typeof result.createdNew === "boolean") {
            receipt = result;
          }
        } catch {
          // Do not persist or return provider exceptions, even as event details.
        }
        if (!this.finish(claim, receipt, audit) || !receipt || claim.step === "membership") break;
      }
      return view(this.require("saga_id", sagaId));
    } finally {
      running.delete(sagaId);
    }
  }

  private claim(sagaId: string, recover: boolean, audit?: ProvisioningAudit): Claim | null {
    return inImmediateTx(this.db, () => {
      const row = this.require("saga_id", sagaId);
      const step = nextStep(row);
      if (terminal(row) || !step) return null;
      const attempts = row[`${step}_attempts`];
      const time = this.now();
      if (row[`${step}_step`] === "in_progress") {
        if (!recover) return null;
        const reset = this.db.prepare(`UPDATE sf_partner_onboarding_sagas SET ${step}_step='pending'
          WHERE saga_id=? AND ${step}_step='in_progress' AND ${step}_attempts=? AND status='running'`)
          .run(sagaId, attempts);
        if (Number(reset.changes) !== 1) return null;
        this.event(row, step, "recovered", time, audit, { attempt: attempts });
      }
      // All interpolated identifiers come exclusively from STEPS / OUTPUT.
      const result = this.db.prepare(`UPDATE sf_partner_onboarding_sagas SET status='running', error_code=NULL,
        ${step}_step='in_progress', ${step}_attempts=${step}_attempts+1, ${step}_last_started_at=?, updated_at=?
        WHERE saga_id=? AND status IN ('running','needs_recovery') AND ${step}_step IN ('pending','failed')
        AND ${step}_attempts=?`).run(time, time, sagaId, attempts);
      if (Number(result.changes) !== 1) return null;
      this.event(row, step, "started", time, audit, { attempt: attempts + 1 });
      return { row, step, attempt: attempts + 1 };
    });
  }

  private async invoke({ row, step }: Claim): Promise<Receipt> {
    const identity = { sagaId: row.saga_id, idempotencyKey: row.idempotency_key, name: row.name };
    if (step === "profile") {
      const result = await this.ports.profile.createProfile({ ...identity, responsibility: row.responsibility });
      return { id: result.botId, createdNew: result.createdNew };
    }
    if (!row.bot_id) throw new Error("MISSING_PROFILE");
    if (step === "session") {
      const result = await this.ports.session.ensureSession({
        ...identity, botId: row.bot_id, runtimeSpec: JSON.parse(row.runtime_spec_json),
      });
      return { id: result.sessionUid, createdNew: result.createdNew };
    }
    if (!row.session_uid) throw new Error("MISSING_SESSION");
    const result = await this.ports.membership.ensureMembership({
      sagaId: row.saga_id, botId: row.bot_id, sessionUid: row.session_uid,
      projectKey: row.project_key, streamId: row.stream_id, role: row.role,
    });
    return { id: result.membershipId, createdNew: result.createdNew };
  }

  private finish({ row, step, attempt }: Claim, receipt: Receipt | null, audit?: ProvisioningAudit): boolean {
    return inImmediateTx(this.db, () => {
      const time = this.now();
      const status = !receipt ? "needs_recovery" : step === "membership" ? "completed" : "running";
      const errorCode = receipt ? null : "STEP_PORT_FAILED";
      // A cancellation during await stops future work but cannot erase a real receipt.
      const result = this.db.prepare(`UPDATE sf_partner_onboarding_sagas SET
        ${step}_step=?, ${OUTPUT[step]}=?, ${step}_created_new=?, error_code=?, updated_at=?,
        completed_at=CASE WHEN status='running' AND ?='completed' THEN ? ELSE completed_at END,
        status=CASE WHEN status='cancelled' THEN status ELSE ? END
        WHERE saga_id=? AND status IN ('running','cancelled') AND ${step}_step='in_progress' AND ${step}_attempts=?`)
        .run(receipt ? "succeeded" : "failed", receipt?.id ?? null, receipt ? Number(receipt.createdNew) : null,
          errorCode, time, status, time, status, row.saga_id, attempt);
      if (Number(result.changes) !== 1) return false;
      this.event(row, step, receipt ? "succeeded" : "failed", time, audit,
        receipt ? { attempt, outputId: receipt.id, createdNew: receipt.createdNew } : { attempt, errorCode });
      return true;
    });
  }

  cancelSaga(key: string, audit?: ProvisioningAudit): SagaView & { retained: { botId?: string; sessionUid?: string } } {
    const row = inImmediateTx(this.db, () => {
      const before = this.require("idempotency_key", key);
      if (before.status === "cancelled") return before;
      const time = this.now();
      const result = this.db.prepare(`UPDATE sf_partner_onboarding_sagas SET status='cancelled',updated_at=?
        WHERE saga_id=? AND status=?`).run(time, before.saga_id, before.status);
      if (Number(result.changes) !== 1) throw new Error("CANCEL_CONFLICT");
      this.event(before, "saga", "cancelled", time, audit);
      return this.require("saga_id", before.saga_id);
    });
    return { ...view(row), retained: {
      ...(row.bot_id ? { botId: row.bot_id } : {}), ...(row.session_uid ? { sessionUid: row.session_uid } : {}),
    } };
  }
}
