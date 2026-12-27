/**
 * W2-B K6 — real three-stage partner provisioning coordinator (`plan → commit → verify`).
 *
 * Why a new coordinator: the older `PartnerOnboardingSaga` has no compensation and its wiring in
 * `waveb-kernel-dispatch.ts` points all three ports at `PROVISIONING_PORT_NOT_CONFIGURED`; the
 * old quick-create path also wrote a fake `superfish-managed` session row. This service never
 * fabricates a member/session row and never reports success for a failed step:
 *
 *   1. `plan` validates the request, asks the injected preview port to resolve the execution
 *      location/model/role, and stores a plan draft. It creates nothing in the real world.
 *   2. `commit` calls the injected real ports in order (`profile → session → membership`),
 *      recording each completed step and the real id the port returned. On any failure it runs
 *      compensation for already-created resources in reverse order and ends in `rolled_back`
 *      (fully cleared) or `partial_rollback_failed` (with `unclearedResources` listing truthfully
 *      what could not be cleared).
 *   3. `verify` reads the created resources back through the injected read-back ports; only all
 *      three real existences produce the `ready` receipt.
 *
 * The state ledger is in-memory (tests use real in-memory objects); no production DB write is
 * made by this module and no `superfish-managed` row is ever inserted.
 */
import { randomUUID } from "node:crypto";

export const PARTNER_SAGA_STEPS = ["profile", "session", "membership"] as const;
export type PartnerSagaStep = (typeof PARTNER_SAGA_STEPS)[number];

export type PartnerSagaStatus =
  | "planned"
  | "committing"
  | "committed"
  | "ready"
  | "verify_failed"
  | "rolled_back"
  | "partial_rollback_failed";

export type PartnerSagaStepStatus =
  | "pending"
  | "running"
  | "succeeded"
  | "failed"
  | "compensated"
  | "compensation_failed";

export interface PartnerSagaRuntimeChoice {
  readonly deviceId: string;
  readonly agentId: string;
  readonly model?: string | null;
}

export interface PartnerSagaPlanInput {
  readonly idempotencyKey: string;
  readonly name: string;
  readonly responsibility: string;
  readonly projectKey: string;
  readonly streamId?: string | null;
  readonly role?: string | null;
  readonly runtime: PartnerSagaRuntimeChoice;
  readonly actor: string;
  readonly onBehalfOf: string;
  readonly recordedBy?: string;
  readonly delegationRef: string;
}

export interface PartnerSagaPreviewResult {
  readonly ok: boolean;
  readonly code?: string;
  readonly message?: string;
  readonly issues?: readonly string[];
}

export interface PartnerSagaStepResult {
  readonly id: string;
  readonly createdNew?: boolean;
}

export interface PartnerSagaStepPort<TCreateInput> {
  /** The real host write port. Must return the id the host actually assigned. */
  readonly create: (input: TCreateInput) => Promise<PartnerSagaStepResult> | PartnerSagaStepResult;
  /** Undo what this step created. Called only for steps whose `create` returned a real id. */
  readonly compensate: (input: {
    readonly planId: string;
    readonly idempotencyKey: string;
    readonly resourceId: string;
  }) => Promise<void> | void;
  /** Read back the resource to prove it really exists; returns a boolean or `{ exists }`. */
  readonly verify: (input: {
    readonly planId: string;
    readonly resourceId: string;
  }) => Promise<boolean | { readonly exists: boolean }> | boolean | { readonly exists: boolean };
}

export interface PartnerSagaPorts {
  /** Execution location / model / role preview. Called by `plan` before a draft exists. */
  readonly preview?: (input: PartnerSagaPlanInput) => Promise<PartnerSagaPreviewResult> | PartnerSagaPreviewResult;
  readonly profile: PartnerSagaStepPort<{
    readonly planId: string;
    readonly idempotencyKey: string;
    readonly name: string;
    readonly responsibility: string;
  }>;
  readonly session: PartnerSagaStepPort<{
    readonly planId: string;
    readonly idempotencyKey: string;
    readonly botId: string;
    readonly name: string;
    readonly runtimeSpec: Record<string, unknown>;
  }>;
  readonly membership: PartnerSagaStepPort<{
    readonly planId: string;
    readonly idempotencyKey: string;
    readonly botId: string;
    readonly sessionUid: string;
    readonly projectKey: string;
    readonly streamId: string | null;
    readonly role: string | null;
  }>;
}

export interface PartnerSagaStepView {
  readonly step: PartnerSagaStep;
  readonly status: PartnerSagaStepStatus;
  readonly resourceId: string | null;
  readonly createdNew: boolean | null;
  readonly startedAt: string | null;
  readonly endedAt: string | null;
  readonly error: string | null;
  readonly compensationError: string | null;
}

export interface PartnerSagaUnclearedResource {
  readonly step: PartnerSagaStep;
  readonly resourceId: string;
  readonly reason: string;
}

export interface PartnerSagaReceipt {
  readonly receiptId: string;
  readonly planId: string;
  readonly idempotencyKey: string;
  readonly status: "ready";
  readonly botId: string;
  readonly sessionUid: string;
  readonly membershipId: string;
  readonly verifiedAt: string;
  readonly createdAt: string;
}

export interface PartnerSagaView {
  readonly planId: string;
  readonly idempotencyKey: string;
  readonly status: PartnerSagaStatus;
  readonly name: string;
  readonly responsibility: string;
  readonly projectKey: string;
  readonly streamId: string | null;
  readonly role: string | null;
  readonly runtime: PartnerSagaRuntimeChoice;
  readonly steps: readonly PartnerSagaStepView[];
  readonly receipt: PartnerSagaReceipt | null;
  readonly unclearedResources: readonly PartnerSagaUnclearedResource[];
  readonly failureCode: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type PartnerSagaPlanOutcome =
  | { readonly ok: true; readonly plan: PartnerSagaView; readonly deduplicated: boolean }
  | { readonly ok: false; readonly code: string; readonly message: string; readonly issues?: readonly string[] };

export type PartnerSagaCommitOutcome =
  | { readonly ok: true; readonly status: "committed" | "ready"; readonly saga: PartnerSagaView }
  | {
    readonly ok: false;
    readonly code: string;
    readonly message: string;
    readonly saga?: PartnerSagaView;
    readonly unclearedResources?: readonly PartnerSagaUnclearedResource[];
  };

export type PartnerSagaVerifyOutcome =
  | { readonly ok: true; readonly receipt: PartnerSagaReceipt; readonly saga: PartnerSagaView }
  | { readonly ok: false; readonly code: string; readonly message: string; readonly failedStep?: PartnerSagaStep; readonly saga?: PartnerSagaView };

export interface PartnerSagaServiceOptions {
  readonly ports: PartnerSagaPorts;
  readonly now?: () => string;
}

interface InternalStep {
  step: PartnerSagaStep;
  status: PartnerSagaStepStatus;
  resourceId: string | null;
  createdNew: boolean | null;
  startedAt: string | null;
  endedAt: string | null;
  error: string | null;
  compensationError: string | null;
}

interface InternalSaga {
  planId: string;
  idempotencyKey: string;
  status: PartnerSagaStatus;
  input: PartnerSagaPlanInput;
  steps: InternalStep[];
  receipt: PartnerSagaReceipt | null;
  unclearedResources: PartnerSagaUnclearedResource[];
  failureCode: string | null;
  createdAt: string;
  updatedAt: string;
}

const ROLE_VALUES = new Set(["pm", "leader", "worker"]);

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).length;
}

function cloneRuntime(runtime: PartnerSagaRuntimeChoice): PartnerSagaRuntimeChoice {
  return { deviceId: runtime.deviceId, agentId: runtime.agentId, ...(runtime.model === undefined ? {} : { model: runtime.model }) };
}

function validatePlanInput(raw: unknown): { ok: true; value: PartnerSagaPlanInput } | { ok: false; issues: string[] } {
  const issues: string[] = [];
  if (!isRecord(raw)) return { ok: false, issues: ["请求内容格式不对"] };
  const idempotencyKey = text(raw.idempotencyKey);
  const name = text(raw.name);
  const responsibility = text(raw.responsibility);
  const projectKey = text(raw.projectKey);
  const actor = text(raw.actor);
  const onBehalfOf = text(raw.onBehalfOf);
  const delegationRef = text(raw.delegationRef);
  if (!idempotencyKey || idempotencyKey.length > 200) issues.push("缺少有效的幂等键");
  if (!name || utf8Bytes(name) > 80) issues.push("伙伴名字为空或超过 80 字节");
  if (!responsibility || utf8Bytes(responsibility) > 2000) issues.push("职责说明为空或过长");
  if (!projectKey) issues.push("缺少所属项目");
  if (!actor || !onBehalfOf || !delegationRef) issues.push("缺少完整的授权四格");
  const roleRaw = raw.role;
  const role = roleRaw === undefined || roleRaw === null || roleRaw === "" ? null : text(roleRaw);
  if (role !== null && !ROLE_VALUES.has(role)) issues.push("岗位只能是 pm / leader / worker");
  const streamId = raw.streamId === undefined || raw.streamId === null || raw.streamId === ""
    ? null : text(raw.streamId);
  if (role === "leader" && !streamId) issues.push("工作线负责人必须指定所属工作线");
  const runtimeRaw = isRecord(raw.runtime) ? raw.runtime : null;
  const deviceId = runtimeRaw ? text(runtimeRaw.deviceId) : "";
  const agentId = runtimeRaw ? text(runtimeRaw.agentId) : "";
  const modelRaw = runtimeRaw && typeof runtimeRaw.model === "string" ? runtimeRaw.model.trim() : "";
  if (!deviceId || !agentId) issues.push("缺少执行位置或执行代理");
  if (issues.length > 0) return { ok: false, issues };
  return {
    ok: true,
    value: {
      idempotencyKey,
      name,
      responsibility,
      projectKey,
      streamId,
      role,
      runtime: { deviceId, agentId, ...(modelRaw ? { model: modelRaw } : { model: null }) },
      actor,
      onBehalfOf,
      ...(typeof raw.recordedBy === "string" && raw.recordedBy.trim() ? { recordedBy: raw.recordedBy.trim() } : {}),
      delegationRef,
    },
  };
}

function samePlan(a: PartnerSagaPlanInput, b: PartnerSagaPlanInput): boolean {
  return a.idempotencyKey === b.idempotencyKey && a.name === b.name && a.responsibility === b.responsibility
    && a.projectKey === b.projectKey && (a.streamId ?? null) === (b.streamId ?? null)
    && (a.role ?? null) === (b.role ?? null)
    && a.runtime.deviceId === b.runtime.deviceId && a.runtime.agentId === b.runtime.agentId
    && (a.runtime.model ?? null) === (b.runtime.model ?? null);
}

function freshStep(step: PartnerSagaStep): InternalStep {
  return { step, status: "pending", resourceId: null, createdNew: null, startedAt: null, endedAt: null, error: null, compensationError: null };
}

function viewOf(rec: InternalSaga): PartnerSagaView {
  return {
    planId: rec.planId,
    idempotencyKey: rec.idempotencyKey,
    status: rec.status,
    name: rec.input.name,
    responsibility: rec.input.responsibility,
    projectKey: rec.input.projectKey,
    streamId: rec.input.streamId ?? null,
    role: rec.input.role ?? null,
    runtime: cloneRuntime(rec.input.runtime),
    steps: rec.steps.map((step) => ({ ...step })),
    receipt: rec.receipt,
    unclearedResources: rec.unclearedResources.map((item) => ({ ...item })),
    failureCode: rec.failureCode,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
  };
}

function errorText(error: unknown): string {
  const raw = error instanceof Error ? error.message : typeof error === "string" ? error : "未知错误";
  return raw.slice(0, 160);
}

function verifyExists(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (isRecord(value) && typeof value.exists === "boolean") return value.exists;
  return false;
}

/**
 * Three-stage coordinator. All state stays in this instance's ledger (plan drafts included) so
 * planning never writes any member row to a database.
 */
export class PartnerSagaService {
  private readonly ports: PartnerSagaPorts;
  private readonly now: () => string;
  private readonly sagas = new Map<string, InternalSaga>();
  private readonly byKey = new Map<string, string>();
  private readonly inFlight = new Set<string>();

  constructor(options: PartnerSagaServiceOptions) {
    if (!options || !options.ports || typeof options.ports !== "object") {
      throw new TypeError("PartnerSagaService requires ports");
    }
    for (const step of PARTNER_SAGA_STEPS) {
      const port = (options.ports as unknown as Record<string, unknown>)[step];
      if (!isRecord(port) || typeof port.create !== "function" || typeof port.compensate !== "function"
        || typeof port.verify !== "function") {
        throw new TypeError(`PartnerSagaService port missing for ${step}`);
      }
    }
    this.ports = options.ports;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  /** Stage 1: validate + preview + store a plan draft. Creates no resource. */
  async plan(raw: unknown): Promise<PartnerSagaPlanOutcome> {
    const validated = validatePlanInput(raw);
    if (!validated.ok) {
      return { ok: false, code: "PARTNER_SAGA_INVALID_INPUT", message: "伙伴建档参数不完整", issues: validated.issues };
    }
    const input = validated.value;
    const existingId = this.byKey.get(input.idempotencyKey);
    if (existingId) {
      const existing = this.sagas.get(existingId)!;
      if (!samePlan(existing.input, input)) {
        return { ok: false, code: "PARTNER_SAGA_IDEMPOTENCY_CONFLICT", message: "同一幂等键对应了不同的建档内容" };
      }
      return { ok: true, plan: viewOf(existing), deduplicated: true };
    }
    if (this.ports.preview) {
      let preview: PartnerSagaPreviewResult;
      try {
        preview = await this.ports.preview(input);
      } catch (error) {
        return { ok: false, code: "PARTNER_SAGA_PREVIEW_FAILED", message: `执行位置预演失败：${errorText(error)}` };
      }
      if (!preview || preview.ok !== true) {
        return {
          ok: false,
          code: preview?.code ?? "PARTNER_SAGA_PREVIEW_FAILED",
          message: preview?.message ?? "执行位置、模型或岗位预演未通过",
          ...(preview?.issues ? { issues: preview.issues } : {}),
        };
      }
    }
    const time = this.now();
    const rec: InternalSaga = {
      planId: `ps_${randomUUID()}`,
      idempotencyKey: input.idempotencyKey,
      status: "planned",
      input,
      steps: PARTNER_SAGA_STEPS.map(freshStep),
      receipt: null,
      unclearedResources: [],
      failureCode: null,
      createdAt: time,
      updatedAt: time,
    };
    this.sagas.set(rec.planId, rec);
    this.byKey.set(input.idempotencyKey, rec.planId);
    return { ok: true, plan: viewOf(rec), deduplicated: false };
  }

  /**
   * Stage 2: call the injected real ports in order. On a failed step, compensate succeeded steps
   * in reverse order. Never returns ok:true when the chain did not fully commit.
   */
  async commit(planId: string): Promise<PartnerSagaCommitOutcome> {
    const rec = this.sagas.get(planId);
    if (!rec) return { ok: false, code: "PARTNER_SAGA_NOT_FOUND", message: "没有找到这份建档计划" };
    if (rec.status === "ready") return { ok: true, status: "ready", saga: viewOf(rec) };
    if (rec.status === "committed") return { ok: true, status: "committed", saga: viewOf(rec) };
    if (rec.status !== "planned") {
      return { ok: false, code: "PARTNER_SAGA_NOT_COMMITTABLE", message: "这份建档计划当前状态不能提交", saga: viewOf(rec) };
    }
    if (this.inFlight.has(planId)) {
      return { ok: false, code: "PARTNER_SAGA_COMMIT_IN_PROGRESS", message: "这份建档计划正在提交中", saga: viewOf(rec) };
    }
    this.inFlight.add(planId);
    rec.status = "committing";
    rec.updatedAt = this.now();
    try {
      for (let index = 0; index < rec.steps.length; index += 1) {
        const step = rec.steps[index]!;
        step.status = "running";
        step.startedAt = this.now();
        try {
          const result = await this.invokeCreate(rec, step.step);
          const id = isRecord(result) ? text((result as { id?: unknown }).id) : "";
          if (!id) throw new Error("PORT_RETURNED_NO_ID");
          step.resourceId = id;
          step.createdNew = typeof (result as { createdNew?: unknown }).createdNew === "boolean"
            ? Boolean((result as { createdNew?: boolean }).createdNew) : null;
          step.status = "succeeded";
          step.endedAt = this.now();
        } catch (error) {
          step.status = "failed";
          step.endedAt = this.now();
          step.error = errorText(error);
          rec.failureCode = "PARTNER_SAGA_STEP_FAILED";
          rec.updatedAt = this.now();
          await this.compensateReverse(rec);
          return {
            ok: false,
            code: "PARTNER_SAGA_COMMIT_FAILED",
            message: `第 ${index + 1} 步「${step.step}」未完成，已按相反顺序补偿已建资源`,
            saga: viewOf(rec),
            unclearedResources: rec.unclearedResources.map((item) => ({ ...item })),
          };
        }
      }
      rec.status = "committed";
      rec.updatedAt = this.now();
      return { ok: true, status: "committed", saga: viewOf(rec) };
    } finally {
      this.inFlight.delete(planId);
    }
  }

  /** Stage 3: read back all created resources; only all real existences write the `ready` receipt. */
  async verify(planId: string): Promise<PartnerSagaVerifyOutcome> {
    const rec = this.sagas.get(planId);
    if (!rec) return { ok: false, code: "PARTNER_SAGA_NOT_FOUND", message: "没有找到这份建档计划" };
    if (rec.status === "ready" && rec.receipt) {
      return { ok: true, receipt: rec.receipt, saga: viewOf(rec) };
    }
    if (rec.status !== "committed") {
      return { ok: false, code: "PARTNER_SAGA_NOT_COMMITTED", message: "只有已提交的建档计划才能回读确认", saga: viewOf(rec) };
    }
    for (const step of rec.steps) {
      const resourceId = step.resourceId;
      if (!resourceId) {
        rec.status = "verify_failed";
        rec.failureCode = "PARTNER_SAGA_VERIFY_FAILED";
        return { ok: false, code: "PARTNER_SAGA_VERIFY_FAILED", message: `第「${step.step}」步缺少资源编号`, failedStep: step.step, saga: viewOf(rec) };
      }
      let exists = false;
      try {
        const port = this.ports[step.step];
        exists = verifyExists(await port.verify({ planId: rec.planId, resourceId }));
      } catch {
        exists = false;
      }
      if (!exists) {
        rec.status = "verify_failed";
        rec.failureCode = "PARTNER_SAGA_VERIFY_FAILED";
        rec.updatedAt = this.now();
        return { ok: false, code: "PARTNER_SAGA_VERIFY_FAILED", message: `第「${step.step}」步回读不到已建资源`, failedStep: step.step, saga: viewOf(rec) };
      }
    }
    const time = this.now();
    const [profile, session, membership] = rec.steps;
    rec.receipt = {
      receiptId: `psr_${randomUUID()}`,
      planId: rec.planId,
      idempotencyKey: rec.idempotencyKey,
      status: "ready",
      botId: profile!.resourceId!,
      sessionUid: session!.resourceId!,
      membershipId: membership!.resourceId!,
      verifiedAt: time,
      createdAt: rec.createdAt,
    };
    rec.status = "ready";
    rec.updatedAt = time;
    return { ok: true, receipt: rec.receipt, saga: viewOf(rec) };
  }

  /** Convenience: plan → commit → verify in one call. Any failure is returned as-is, never wrapped as ok. */
  async run(raw: unknown): Promise<PartnerSagaVerifyOutcome | PartnerSagaPlanOutcome | PartnerSagaCommitOutcome> {
    const planned = await this.plan(raw);
    if (!planned.ok) return planned;
    const committed = await this.commit(planned.plan.planId);
    if (!committed.ok) return committed;
    return this.verify(planned.plan.planId);
  }

  get(planId: string): PartnerSagaView | null {
    const rec = this.sagas.get(planId);
    return rec ? viewOf(rec) : null;
  }

  getByIdempotencyKey(key: string): PartnerSagaView | null {
    const id = this.byKey.get(key);
    return id ? viewOf(this.sagas.get(id)!) : null;
  }

  list(): readonly PartnerSagaView[] {
    return Array.from(this.sagas.values()).map(viewOf);
  }

  private async invokeCreate(rec: InternalSaga, step: PartnerSagaStep): Promise<PartnerSagaStepResult> {
    const [profile, session, membership] = rec.steps;
    if (step === "profile") {
      const out = await this.ports.profile.create({
        planId: rec.planId,
        idempotencyKey: rec.idempotencyKey,
        name: rec.input.name,
        responsibility: rec.input.responsibility,
      });
      return { id: out.id, ...(out.createdNew === undefined ? {} : { createdNew: out.createdNew }) };
    }
    if (!profile?.resourceId) throw new Error("MISSING_PROFILE");
    if (step === "session") {
      const out = await this.ports.session.create({
        planId: rec.planId,
        idempotencyKey: rec.idempotencyKey,
        botId: profile.resourceId,
        name: rec.input.name,
        runtimeSpec: {
          deviceId: rec.input.runtime.deviceId,
          agentId: rec.input.runtime.agentId,
          model: rec.input.runtime.model ?? null,
        },
      });
      return { id: out.id, ...(out.createdNew === undefined ? {} : { createdNew: out.createdNew }) };
    }
    if (!session?.resourceId) throw new Error("MISSING_SESSION");
    const out = await this.ports.membership.create({
      planId: rec.planId,
      idempotencyKey: rec.idempotencyKey,
      botId: profile.resourceId,
      sessionUid: session.resourceId,
      projectKey: rec.input.projectKey,
      streamId: rec.input.streamId ?? null,
      role: rec.input.role ?? null,
    });
    return { id: out.id, ...(out.createdNew === undefined ? {} : { createdNew: out.createdNew }) };
  }

  private async compensateReverse(rec: InternalSaga): Promise<void> {
    for (let index = rec.steps.length - 1; index >= 0; index -= 1) {
      const step = rec.steps[index]!;
      if (step.status !== "succeeded" || !step.resourceId) continue;
      try {
        await this.ports[step.step].compensate({
          planId: rec.planId,
          idempotencyKey: rec.idempotencyKey,
          resourceId: step.resourceId,
        });
        step.status = "compensated";
      } catch (error) {
        step.status = "compensation_failed";
        step.compensationError = errorText(error);
        rec.unclearedResources.push({
          step: step.step,
          resourceId: step.resourceId,
          reason: step.compensationError,
        });
      }
    }
    rec.status = rec.unclearedResources.length === 0 ? "rolled_back" : "partial_rollback_failed";
    rec.updatedAt = this.now();
  }
}
